import json
from collections.abc import Callable, Iterable, Mapping
from datetime import date, datetime, timezone
from functools import cache
from types import UnionType
from typing import Annotated, Any, ClassVar, Generic, Literal, TypedDict, TypeVar, Union, get_args, get_origin

from pydantic import (
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    JsonValue,
    SecretStr,
    SerializerFunctionWrapHandler,
    StrictFloat,
    field_validator,
    model_serializer,
    model_validator,
)
from pydantic import ValidationError as PydanticValidationError

from .errors import ValidationError
from .ids import (
    _has_surrogate,
    _is_blank,
    _reject_proto_keys,
    _require_clean_json,
    _require_json_depth,
    _require_no_control,
    _require_unit,
    canonical_entity_id,
    normalize_rel_type,
    type_name,
)

__all__ = [
    "JsonValue",
    "Evidence",
    "Entity",
    "Certification",
    "Relation",
    "GraphDiff",
    "Preference",
    "DecisionStep",
    "DecisionTrace",
    "InsertResult",
    "InsertWarning",
    "Page",
    "DeleteResult",
    "DecayResult",
    "PruneResult",
    "DedupeGroup",
    "DedupeResult",
    "RenameTypeResult",
    "RetypeResult",
    "MigrateAttributesResult",
    "DuplicateEntityGroup",
    "CypherResult",
    "EntityInput",
    "EvidenceInput",
    "CertificationInput",
    "RelationInput",
    "PreferenceInput",
    "DecisionTraceInput",
    "Extraction",
    "LLMConfig",
    "PromptTemplate",
    "ExtractionInstructions",
    "ExtractionPrompts",
    "ParsedDocument",
    "RetrievalSeed",
    "Subgraph",
    "RetrievalResult",
    "ContextData",
    "ContextEvidence",
    "ContextLabel",
    "ContextRecord",
    "RelationConflict",
    "CitationReport",
    "UnsupportedSentence",
    "SearchPassage",
    "SearchHit",
    "SearchResult",
    "Neighbor",
    "NeighborsResult",
    "ImpactedEntity",
    "ImpactResult",
    "ChangeImpactResult",
    "PathStep",
    "PathResult",
    "Stance",
    "Status",
    "MergeRewrite",
    "MergeRecord",
    "UnmergeResult",
    "SourceDiff",
    "SyncedSource",
    "SyncResult",
    "SyncStatus",
    "CodeLimits",
    "CodeFile",
    "CodeTotals",
    "CodeSkip",
    "CodeNotice",
    "CodeIndexResult",
    "SourceVersion",
    "Tombstone",
    "TermCoverage",
    "AnswerabilityReport",
    "LintIssue",
    "Readiness",
    "NamespaceInfo",
    "validation_error",
]

_KEY_SYNONYMS = {
    "entity_types": "entities",
    "node_types": "entities",
    "nodes": "entities",
    "relation_types": "relations",
    "relationship_types": "relations",
    "edge_types": "relations",
    "edges": "relations",
    "graph_name": "graph",
    "graphName": "graph",
}


_LISTED_KEYS = 8
_JSON_TYPES = {
    "string": "string",
    "int": "integer",
    "float": "number",
    "bool": "boolean",
    "list": "array",
    "tuple": "array",
    "dict": "object",
    "model": "object",
    "model_attributes": "object",
}
_BOUNDS = {
    "greater_than": ("gt", ">"),
    "greater_than_equal": ("ge", ">="),
    "less_than": ("lt", "<"),
    "less_than_equal": ("le", "<="),
}


def _edit_distance(a: str, b: str) -> int:
    """Count the single-character insertions, deletions, and substitutions that turn one string into another.

    @param a (str): the first string.
    @param b (str): the second string.
    @return (int): the Levenshtein distance.
    """
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def suggest_key(key: str, valid: list[str], max_edits: int = 2) -> str | None:
    """Pick the valid key closest to an unknown one: a synonym, else the nearest within max_edits, else one ending _key.

    @param key (str): the unknown key.
    @param valid (list[str]): the accepted keys in declared order.
    @param max_edits (int): the most edits a suggestion may be away.
    @return (str | None): the suggestion, or None when nothing is close.
    """
    synonym = _KEY_SYNONYMS.get(key)
    if synonym is not None and synonym in valid:
        return synonym
    best: str | None = None
    limit = min(max_edits, len(key) - 1)
    for candidate in valid:
        distance = _edit_distance(key, candidate)
        if distance <= limit:
            best, limit = candidate, distance - 1
    if best is None:
        best = next((candidate for candidate in valid if candidate.endswith(f"_{key}")), None)
    return best


def did_you_mean(suggestion: str | None) -> str:
    """The suffix that offers a suggested name, or "" without one.

    @param suggestion (str | None): the suggested name.
    @return (str): the suffix, such as "; did you mean 'name'?".
    """
    return f"; did you mean {suggestion!r}?" if suggestion else ""


def key_hint(key: str, valid: list[str], noun: str = "keys") -> str:
    """The suffix of an unknown-key error: the closest valid key, and every valid key when there are few.

    @param key (str): the unknown key.
    @param valid (list[str]): the accepted keys in declared order.
    @param noun (str): what the keys are called in the list, such as "keys" or "options".
    @return (str): the suffix, such as "; did you mean 'name'? (valid keys: id, type, name)", or "".
    """
    hint = did_you_mean(suggest_key(key, valid))
    if 0 < len(valid) <= _LISTED_KEYS:
        hint += f" (valid {noun}: {', '.join(valid)})"
    return hint


class _NoOptions(TypedDict):
    pass


def check_options(method: str, given: Iterable[str], allowed: Iterable[str]) -> None:
    """Reject option names a method does not accept, naming the first unknown one and the closest accepted one.

    @param method (str): the method the options belong to, for the message.
    @param given (Iterable[str]): the option names the caller passed.
    @param allowed (Iterable[str]): the accepted names in declared order.
    @return (None): nothing; raises ValidationError on an unknown name.
    """
    accepted = list(allowed)
    unknown = sorted(str(k) for k in given if k not in accepted)
    if unknown:
        raise ValidationError(
            f"unknown option {unknown[0]!r} for {method}{key_hint(unknown[0], accepted, 'options')}",
            code="unknown_key",
            field=unknown[0],
        )


def _nested_input(annotation: Any) -> "tuple[type[InputModel] | None, bool]":
    """Find the input model a field holds, directly or as a list, through optional unions.

    @param annotation (Any): the field annotation.
    @return (tuple[type[InputModel] | None, bool]): the model, or None, and whether the field is a list of it.
    """
    origin = get_origin(annotation)
    if origin in (Union, UnionType):
        for arg in get_args(annotation):
            model, many = _nested_input(arg)
            if model is not None:
                return model, many
        return None, False
    if origin is list:
        model, _ = _nested_input(get_args(annotation)[0])
        return model, model is not None
    if isinstance(annotation, type) and issubclass(annotation, InputModel):
        return annotation, False
    return None, False


@cache
def _input_fields(model: "type[InputModel]") -> "tuple[dict[str, Any], tuple[tuple[str, type[InputModel], bool], ...]]":
    """Build an input model's accepted keys and its nested input fields once per model class.

    @param model (type[InputModel]): the input model.
    @return (tuple[dict[str, Any], tuple[tuple[str, type[InputModel], bool], ...]]): each accepted key, alias or
        name, to its field, in declared order, and the (key, nested model, is list) of each field holding a model.
    """
    fields: dict[str, Any] = {field.alias or name: field for name, field in model.model_fields.items()}
    fields.update(model.model_fields)
    nested = ((key, *_nested_input(field.annotation)) for key, field in fields.items())
    return fields, tuple((key, sub, many) for key, sub, many in nested if sub is not None)


def _unknown_key(model: "type[InputModel]", value: Any, label: str, path: str = "") -> ValidationError | None:
    """Walk raw input against an input model and report the first unknown key, depth first in declared order.

    @param model (type[InputModel]): the model the value should match.
    @param value (Any): the raw input.
    @param label (str): what the input is, for the message.
    @param path (str): the location of the value inside the input, such as "entities[0]".
    @return (ValidationError | None): the error, or None when every key is known.
    """
    if not isinstance(value, Mapping):
        return None
    fields, nested_fields = _input_fields(model)
    unknown = sorted(str(k) for k in value if k not in fields)
    if unknown:
        where = f"{label}.{path}" if path else label
        return ValidationError(
            f"unknown key {unknown[0]!r} in {where}{key_hint(unknown[0], list(fields))}",
            code="unknown_key",
            field=f"{path}.{unknown[0]}" if path else unknown[0],
        )
    for key, nested, many in nested_fields:
        if key not in value:
            continue
        items = value[key] if many else [value[key]]
        if many and not isinstance(items, list | tuple):
            continue
        for i, item in enumerate(items):
            at = f"{path}.{key}" if path else key
            found = _unknown_key(nested, item, label, f"{at}[{i}]" if many else at)
            if found:
                return found
    return None


def _check(
    check: Callable[[str, Any], None], label: str, *fields: str, mode: Literal["before", "after"] = "after"
) -> Any:
    """Build a pydantic field validator that runs a label-taking check and passes the value through.

    @param check (Callable[[str, Any], None]): the check, raising ValidationError on a bad value.
    @param label (str): the field label for the error message.
    @param fields (str): the fields to validate.
    @param mode (Literal["before", "after"]): run the check on the raw input or on the parsed value.
    @return (Any): the field validator.
    """

    def run(cls: type, value: Any) -> Any:
        check(label, value)
        return value

    return field_validator(*fields, mode=mode)(run)


class InputModel(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    input_label: ClassVar[str] = "input"

    @model_validator(mode="before")
    @classmethod
    def _reject_unknown_keys(cls, data: Any) -> Any:
        found = _unknown_key(cls, data, cls.input_label)
        if found:
            raise found
        return data


class TopInputModel(InputModel):
    def __init__(self, /, **data: Any) -> None:
        """Validate keyword fields, raising SelfGraph's ValidationError with one "path: message" line per issue.

        Only top-level inputs override __init__: pydantic calls a custom __init__ for nested models too, which
        would cut the path of an error inside them.

        @param data (Any): the model fields.
        """
        try:
            super().__init__(**data)
        except PydanticValidationError as exc:
            raise validation_error(f"invalid {self.input_label}", exc) from None


M = TypeVar("M", bound=BaseModel)


def as_input(model: type[M], value: Any, what: str) -> M | None:
    """Coerce an input argument: a model instance passes through, a mapping is validated, None stays None.

    A mapping with a non-string top-level key cannot be expanded into ``**data`` at all: Python raises a bare
    TypeError before any validator runs, so the coded error a bad key one level down gets never happens there.
    That check runs here, on the raw mapping, because it is the last place that can still see the key.

    @param model (type[M]): the input model.
    @param value (Any): the argument.
    @param what (str): a label for the error message.
    @return (M | None): the model instance, or None.
    """
    if value is None or isinstance(value, model):
        return value
    if isinstance(value, Mapping):
        not_string = sorted(repr(k) for k in value if not isinstance(k, str))
        if not_string:
            label = getattr(model, "input_label", what)
            raise ValidationError(
                f"unknown key {not_string[0]} in {label}; keys must be strings",
                code="unknown_key",
                field=not_string[0],
            )
    try:
        return model.model_validate(value)
    except PydanticValidationError as exc:
        raise validation_error(f"invalid {what}", exc) from None


def _issue_message(err: Mapping[str, Any]) -> str:
    """Describe one pydantic error in the wording the TypeScript port uses for the same zod issue.

    @param err (Mapping[str, Any]): one entry of a pydantic ValidationError's errors().
    @return (str): the message, such as "field required" or "expected string".
    """
    kind, ctx = err["type"], err.get("ctx") or {}
    if kind == "int_from_float":
        return "expected integer"
    if kind == "missing":
        return "field required"
    base = kind.removesuffix("_type").removesuffix("_parsing")
    if base != kind and base in _JSON_TYPES:
        return f"expected {_JSON_TYPES[base]}"
    if kind == "literal_error" and "expected" in ctx:
        return f"expected {ctx['expected']}"
    key, op = _BOUNDS.get(kind, ("", ""))
    if key in ctx:
        bound = ctx[key]
        return f"must be {op} {int(bound) if isinstance(bound, float) and bound.is_integer() else bound}"
    msg = str(err["msg"]).removeprefix("Value error, ")
    return msg[:1].lower() + msg[1:]


def _issue_path(err: Mapping[str, Any]) -> str:
    """Render one pydantic error's location as entities[0].name.

    @param err (Mapping[str, Any]): one entry of a pydantic ValidationError's errors().
    @return (str): the path, or "" at the root.
    """
    path = ""
    for part in err["loc"]:
        if isinstance(part, int) and not isinstance(part, bool):
            path += f"[{part}]"
        else:
            path += f".{part}" if path else str(part)
    return path


def issue_line(err: Mapping[str, Any]) -> str:
    """Format one pydantic error as an "entities[0].name: message" line, or the message alone at the root.

    @param err (Mapping[str, Any]): one entry of a pydantic ValidationError's errors().
    @return (str): the line.
    """
    path = _issue_path(err)
    message = _issue_message(err)
    return f"{path}: {message}" if path else message


def validation_error(head: str, exc: PydanticValidationError) -> ValidationError:
    """Turn a pydantic ValidationError into SelfGraph's, one "path: message" line per issue, at the first issue's field.

    One issue stays inline after the heading; several go on indented lines.

    @param head (str): what failed, such as "invalid facts".
    @param exc (PydanticValidationError): the error.
    @return (ValidationError): the error.
    """
    issues = exc.errors()
    lines = [issue_line(err) for err in issues]
    message = f"{head}: {lines[0]}" if len(lines) == 1 else head + ":" + "".join(f"\n  {line}" for line in lines)
    return ValidationError(message, field=_issue_path(issues[0]) or None)


T = TypeVar("T")

Stance = Literal["preference", "disinterest"]
Status = Literal["active", "completed", "reversed"]


class Evidence(BaseModel):
    source_id: str
    source_version: str
    chunk_id: str | None = None
    quote: str | None = None
    start_offset: int | None = None
    end_offset: int | None = None
    confidence: float | None = None


class InsertWarning(BaseModel):
    code: str
    message: str
    source_id: str | None = None
    chunk_id: str | None = None
    merge_id: str | None = None


class Entity(BaseModel):
    warnings: list[InsertWarning] = Field(default_factory=list)
    id: str
    type: str
    name: str
    aliases: list[str] = Field(default_factory=list)
    external_ids: dict[str, str] = Field(default_factory=dict)
    properties: dict[str, JsonValue] = Field(default_factory=dict)
    source_count: int = 0
    created_at: datetime
    updated_at: datetime
    relevance: float | None = None
    relevance_at: datetime | None = None
    placeholder: bool = False


class Certification(BaseModel):
    by: str
    at: datetime
    until: datetime | None = None


class Relation(BaseModel):
    warnings: list[InsertWarning] = Field(default_factory=list)
    id: str
    revision: int
    from_entity: str
    type: str
    to_entity: str
    properties: dict[str, JsonValue] = Field(default_factory=dict)
    event_time: datetime | None = None
    created_at: datetime
    is_current: bool
    source_count: int = 0
    invalidated_at: datetime | None = None
    invalidated_by: str | None = None
    invalidated_known_at: datetime | None = None
    relevance: float | None = None
    relevance_at: datetime | None = None
    certified_at: datetime | None = None
    certified_by: str | None = None
    certifications: list[Certification] = Field(default_factory=list)


class Preference(BaseModel):
    warnings: list[InsertWarning] = Field(default_factory=list)
    id: str
    revision: int
    profile_id: str
    subject_entity: str
    stance: Stance
    key: str
    value_entity: str
    about_entity: str | None = None
    strength: float | None = None
    properties: dict[str, JsonValue] = Field(default_factory=dict)
    event_time: datetime | None = None
    created_at: datetime
    is_current: bool
    invalidated_at: datetime | None = None
    invalidated_by: str | None = None
    invalidated_known_at: datetime | None = None


class DecisionStep(BaseModel):
    order: int
    relation_id: str
    from_entity: str
    to_entity: str


class DecisionTrace(BaseModel):
    warnings: list[InsertWarning] = Field(default_factory=list)
    id: str
    actor_entity: str | None = None
    title: str
    summary: str | None = None
    rationale: str | None = None
    status: Status
    outcome_entity: str | None = None
    alternative_entities: list[str] = Field(default_factory=list)
    steps: list[DecisionStep] = Field(default_factory=list)
    event_time: datetime | None = None
    created_at: datetime
    updated_at: datetime


class MergeRewrite(BaseModel):
    kind: Literal["relation", "preference", "decision"]
    id: str
    original: dict[str, JsonValue] = Field(default_factory=dict)
    rewritten: dict[str, JsonValue] = Field(default_factory=dict)
    existed: bool = False
    dropped: bool = False
    evidence: list[Evidence] = Field(default_factory=list)
    evidence_via: list[list[str]] = Field(default_factory=list)


class MergeRecord(BaseModel):
    id: str
    survivor_id: str
    absorbed_id: str
    absorbed: dict[str, JsonValue] = Field(default_factory=dict)
    reason: str
    confidence: float
    source_id: str | None = None
    source_ids: list[str] = Field(default_factory=list)
    added_aliases: list[str] = Field(default_factory=list)
    added_external_ids: list[str] = Field(default_factory=list)
    added_properties: list[str] = Field(default_factory=list)
    rewrites: list[MergeRewrite] = Field(default_factory=list)
    created_at: datetime
    reverted_at: datetime | None = None


class SourceDiff(BaseModel):
    kept: list[str] = Field(default_factory=list)
    added: list[str] = Field(default_factory=list)
    retired: list[str] = Field(default_factory=list)


class SourceVersion(BaseModel):
    id: str
    source_id: str
    media_type: str
    metadata: dict[str, JsonValue] = Field(default_factory=dict)
    event_time: datetime | None = None
    created_at: datetime


class Tombstone(BaseModel):
    id: str
    kind: Literal["entity", "relation"]
    type: str
    cause: Literal["delete", "prune", "dedupe"]
    deleted_at: datetime
    from_entity: str | None = None
    to_entity: str | None = None


TimelineChange = Literal[
    "entity_created",
    "relation_added",
    "relation_revised",
    "relation_retired",
    "relation_certified",
    "relation_uncertified",
    "preference_added",
    "preference_revised",
    "preference_retired",
    "decision_created",
    "decision_updated",
    "entity_merged",
    "entity_unmerged",
    "source_version_added",
    "entity_deleted",
    "relation_deleted",
]
TIMELINE_CHANGES: tuple[str, ...] = get_args(TimelineChange)


class TimelineEvent(BaseModel):
    at: datetime
    change: TimelineChange
    record: Entity | Relation | Preference | DecisionTrace | MergeRecord | SourceVersion | Tombstone


class GraphDiff(BaseModel):
    since: datetime
    until: datetime
    relations_added: list[Relation] = Field(default_factory=list)
    relations_retired: list[Relation] = Field(default_factory=list)
    relations_revised: list[Relation] = Field(default_factory=list)
    entities_created: list[Entity] = Field(default_factory=list)
    relations_certified: list[Relation] = Field(default_factory=list)
    relations_uncertified: list[Relation] = Field(default_factory=list)
    preferences_added: list[Preference] = Field(default_factory=list)
    preferences_revised: list[Preference] = Field(default_factory=list)
    preferences_retired: list[Preference] = Field(default_factory=list)
    decisions_created: list[DecisionTrace] = Field(default_factory=list)
    decisions_updated: list[DecisionTrace] = Field(default_factory=list)
    entities_merged: list[MergeRecord] = Field(default_factory=list)
    entities_unmerged: list[MergeRecord] = Field(default_factory=list)
    source_versions_added: list[SourceVersion] = Field(default_factory=list)
    entities_deleted: list[Tombstone] = Field(default_factory=list)
    relations_deleted: list[Tombstone] = Field(default_factory=list)
    limitations: list[str] = Field(default_factory=lambda: ["Entity edits are not visible."])
    next_cursor: str | None = None

    def timeline(self) -> list[TimelineEvent]:
        """The same changes as one list of events, oldest first, each at the known time that put it in the window.

        @return (list[TimelineEvent]): one event per list entry, ordered by time, change kind, id, and revision.
        """
        from ._diff import timeline

        return timeline(self)


class InsertResult(BaseModel):
    source_id: str | None = None
    source_version: str | None = None
    created_at: datetime
    entities: list[Entity] = Field(default_factory=list)
    relations: list[Relation] = Field(default_factory=list)
    preferences: list[Preference] = Field(default_factory=list)
    decisions: list[DecisionTrace] = Field(default_factory=list)
    warnings: list[InsertWarning] = Field(default_factory=list)
    merges: list[MergeRecord] = Field(default_factory=list)
    tiers: dict[str, str] = Field(default_factory=dict)
    source_diff: SourceDiff | None = None


SyncStatus = Literal["unchanged", "added", "updated", "removed", "failed"]


class SyncedSource(BaseModel):
    source_id: str
    status: SyncStatus
    source_version: str | None = None
    source_diff: SourceDiff | None = None
    result: InsertResult | None = None


class SyncResult(BaseModel):
    sources: list[SyncedSource] = Field(default_factory=list)
    warnings: list[InsertWarning] = Field(default_factory=list)


class CodeLimits(BaseModel):
    files: int = 5000
    file_bytes: int = 1_048_576
    total_bytes: int = 52_428_800
    entries: int = 200_000
    entities: int = 200_000
    relations: int = 500_000


class CodeSkip(BaseModel):
    path: str
    reason: str
    message: str


class CodeNotice(BaseModel):
    path: str
    line: int | None = None
    code: str
    message: str


class CodeFile(BaseModel):
    path: str
    status: SyncStatus
    language: str | None = None
    source_version: str | None = None
    entities: int = 0
    relations: int = 0
    source_diff: SourceDiff | None = None


class CodeTotals(BaseModel):
    files: dict[str, int] = Field(default_factory=dict)
    skipped: int = 0
    entities: int = 0
    relations: int = 0
    retired: int = 0


class CodeIndexResult(BaseModel):
    roots: list[str] = Field(default_factory=list)
    files: list[CodeFile] = Field(default_factory=list)
    skipped: list[CodeSkip] = Field(default_factory=list)
    notices: list[CodeNotice] = Field(default_factory=list)
    ignored: int = 0
    warnings: list[InsertWarning] = Field(default_factory=list)
    totals: CodeTotals = Field(default_factory=CodeTotals)


class UnmergeResult(BaseModel):
    merge: MergeRecord
    entity: Entity
    survivor: Entity | None = None
    relations: list[Relation] = Field(default_factory=list)
    preferences: list[Preference] = Field(default_factory=list)
    decisions: list[DecisionTrace] = Field(default_factory=list)


class Page(BaseModel, Generic[T]):
    items: list[T] = Field(default_factory=list)
    next_cursor: str | None = None


class DeleteResult(BaseModel):
    warnings: list[InsertWarning] = Field(default_factory=list)
    deleted_entities: int = 0
    deleted_relation_versions: int = 0
    deleted_decisions: int = 0
    deleted_preference_versions: int = 0
    restored_relations: int = 0


class DecayResult(BaseModel):
    dry_run: bool
    half_life_days: float
    now: datetime
    entities: dict[str, float] = Field(default_factory=dict)
    relations: dict[str, float] = Field(default_factory=dict)
    updated_entities: int = 0
    updated_relations: int = 0


class _PlanResult(BaseModel):
    @model_serializer(mode="wrap")
    def _omit_plan_deletes(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        """Serialize the result, leaving out the deleted block a dry run never fills.

        @param handler (SerializerFunctionWrapHandler): pydantic's default serializer.
        @return (dict[str, Any]): the serialized result.
        """
        data = handler(self)
        if getattr(self, "deleted", None) is None:
            data.pop("deleted", None)
        return data


class PruneResult(_PlanResult):
    dry_run: bool
    entity_ids: list[str] = Field(default_factory=list)
    relation_ids: list[str] = Field(default_factory=list)
    certified: list[str] = Field(default_factory=list)
    merge_ids: list[str] = Field(default_factory=list)
    retired_versions: dict[str, int] = Field(default_factory=dict)
    deleted: DeleteResult | None = None
    note: str | None = None


class DedupeGroup(BaseModel):
    from_entity: str
    type: str
    to_entity: str
    survivor: str
    duplicates: list[str] = Field(default_factory=list)
    conflicts: dict[str, list[str]] = Field(default_factory=dict)
    versions_lost: dict[str, int] = Field(default_factory=dict)


class DedupeResult(_PlanResult):
    dry_run: bool
    groups: list[DedupeGroup] = Field(default_factory=list)
    certified: list[DedupeGroup] = Field(default_factory=list)
    deleted: DeleteResult | None = None
    note: str | None = None


class MigrateAttributesResult(BaseModel):
    dry_run: bool
    entities: int = 0
    conflicts: list[str] = Field(default_factory=list)


class RenameTypeResult(BaseModel):
    dry_run: bool
    old: str
    new: str
    entities: int = 0
    relations: int = 0
    preferences: int = 0
    decisions: int = 0
    conflicts: list[str] = Field(default_factory=list)
    warnings: list[InsertWarning] = Field(default_factory=list)


class RetypeResult(BaseModel):
    entity: Entity
    old_id: str
    old_type: str
    relations: int = 0
    preferences: int = 0
    decisions: int = 0
    warnings: list[InsertWarning] = Field(default_factory=list)


class DuplicateEntityGroup(BaseModel):
    entities: list[str]
    reason: Literal["external_id", "alias", "similarity"]
    confidence: float


class CypherResult(BaseModel):
    columns: list[str] = Field(default_factory=list)
    rows: list[dict[str, Any]] = Field(default_factory=list)
    counters: dict[str, int] = Field(default_factory=dict)
    warnings: list[str] = Field(default_factory=list)

    @field_validator("rows", mode="before")
    @classmethod
    def _result_depth(cls, rows: Any) -> Any:
        """Bound result cell nesting. @param rows (Any): rows. @return (Any): checked rows."""
        containers = (dict, list, tuple)
        pending = [(value, 0) for row in rows for value in row.values() if isinstance(value, containers)]
        while pending:
            value, depth = pending.pop()
            if depth >= 254:
                raise ValidationError("run_cypher result exceeds the maximum nesting depth of 254", field="rows")
            items = value.values() if isinstance(value, dict) else value
            pending.extend((item, depth + 1) for item in items if isinstance(item, containers))
        return rows


class EntityInput(InputModel):
    input_label: ClassVar[str] = "entity"

    id: str | None = None
    type: str
    name: str
    aliases: list[str] = Field(default_factory=list)
    external_ids: dict[str, str] = Field(default_factory=dict)
    properties: dict[str, JsonValue] = Field(default_factory=dict)

    @model_validator(mode="before")
    @classmethod
    def _derive_type(cls, data: Any) -> Any:
        """Fill type from id. @param data (Any): raw input. @return (Any): input with type."""
        if isinstance(data, Mapping) and "type" not in data and isinstance(data.get("id"), str):
            cls._reject_unknown_keys(data)
            return {**data, "type": canonical_entity_id(data["id"]).split(":", 1)[0]}
        return data

    @field_validator("type", "name")
    @classmethod
    def _require_non_empty(cls, value: str) -> str:
        if not value or _is_blank(value):
            raise ValidationError(
                "entity type and name cannot be empty; an entity needs both, e.g. type='Person', name='Jane Doe'"
            )
        return value.strip()

    @field_validator("aliases")
    @classmethod
    def _clean_aliases(cls, value: list[str]) -> list[str]:
        for alias in value:
            if not isinstance(alias, str):
                raise ValidationError(f"entity alias must be a string, got {type_name(alias)}")
            _require_no_control("entity alias", alias)
        return value

    _proto_keys = field_validator("external_ids", "properties", mode="before")(_reject_proto_keys)
    _clean_json = _check(_require_clean_json, "entity property and external id", "external_ids", "properties")
    _json_depth = _check(_require_json_depth, "entity property and external id", "properties", mode="before")


def _facts_time(value: Any) -> Any:
    """Read a facts time as parse_time reads ISO 8601 text, with no relative form and the TypeScript port's errors.

    @param value (Any): a datetime, a date, ISO 8601 text, or None.
    @return (Any): the datetime, or None; raises ValueError for any other type or for text that is not ISO 8601.
    """
    if value is None or isinstance(value, datetime):
        return value
    if not isinstance(value, str | date):
        raise ValueError("Invalid input")
    from ._ops import parse_time

    try:
        return parse_time(value, "event_time", relative=False)
    except ValidationError as exc:
        raise ValueError(f"Invalid ISO 8601 string: {json.dumps(value, ensure_ascii=False)}") from exc


FactsTime = Annotated[datetime | None, BeforeValidator(_facts_time)]


def _evidence_offset(value: Any) -> Any:
    """Reject nonnumeric evidence offsets before integer validation.

    @param value (Any): the raw offset.
    @return (Any): the numeric offset or None.
    """
    if value is not None and (isinstance(value, bool) or not isinstance(value, int | float)):
        raise ValueError("expected number")
    return value


class EvidenceInput(InputModel):
    input_label: ClassVar[str] = "evidence"

    source_id: str
    chunk_id: str | None = None
    quote: str | None = None
    start_offset: Annotated[int | None, BeforeValidator(_evidence_offset)] = None
    end_offset: Annotated[int | None, BeforeValidator(_evidence_offset)] = None
    confidence: StrictFloat | None = None

    _clean_source_id = _check(_require_no_control, "evidence source_id", "source_id")

    @field_validator("chunk_id")
    @classmethod
    def _clean_chunk_id(cls, value: str | None) -> str | None:
        if value is not None:
            _require_no_control("evidence chunk_id", value)
        return value

    @field_validator("quote")
    @classmethod
    def _clean_quote(cls, value: str | None) -> str | None:
        if value is not None and _has_surrogate(value):
            raise ValidationError("evidence quote cannot contain unpaired surrogate characters")
        return value

    @field_validator("confidence")
    @classmethod
    def _finite_confidence(cls, value: float | None) -> float | None:
        if value is not None:
            _require_unit("evidence confidence", value, finite=True)
        return value


class CertificationInput(InputModel):
    input_label: ClassVar[str] = "certification"

    by: str
    at: FactsTime = None
    until: FactsTime = None

    @field_validator("by")
    @classmethod
    def _require_by(cls, value: str) -> str:
        if not value.strip():
            raise ValidationError("certification by must be a non-empty string")
        _require_no_control("certification by", value)
        return value

    @model_validator(mode="after")
    def _require_at(self) -> "CertificationInput":
        if self.at is None:
            raise ValidationError("certification at must be a datetime or ISO 8601 text")
        from ._serde import aware

        if aware(self.at) > datetime.now(timezone.utc):
            raise ValidationError("certification at must not be in the future")
        return self


class RelationInput(InputModel):
    input_label: ClassVar[str] = "relation"

    id: str | None = None
    from_entity: str
    type: str
    to_entity: str
    properties: dict[str, JsonValue] = Field(default_factory=dict)
    event_time: FactsTime = None
    evidence: list[EvidenceInput] = Field(default_factory=list)
    certifications: list[CertificationInput] = Field(default_factory=list)

    @field_validator("type")
    @classmethod
    def _normalize_type(cls, value: str) -> str:
        return normalize_rel_type(value)

    @model_serializer(mode="wrap")
    def _omit_no_certifications(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        """Serialize the relation, leaving out certifications when it lists none, as the TypeScript port does.

        @param handler (SerializerFunctionWrapHandler): pydantic's default serializer.
        @return (dict[str, Any]): the serialized relation.
        """
        data = handler(self)
        if not self.certifications:
            data.pop("certifications", None)
        return data

    _proto_keys = field_validator("properties", mode="before")(_reject_proto_keys)
    _clean_json = _check(_require_clean_json, "relation property", "properties")
    _json_depth = _check(_require_json_depth, "relation property", "properties", mode="before")


class PreferenceInput(InputModel):
    input_label: ClassVar[str] = "preference"

    id: str | None = None
    subject_entity: str
    stance: Stance = "preference"
    key: str
    value_entity: str
    about_entity: str | None = None
    strength: StrictFloat | None = None
    properties: dict[str, JsonValue] = Field(default_factory=dict)
    event_time: FactsTime = None

    _clean_key = _check(_require_no_control, "preference key", "key")
    _proto_keys = field_validator("properties", mode="before")(_reject_proto_keys)
    _clean_json = _check(_require_clean_json, "preference property", "properties")
    _json_depth = _check(_require_json_depth, "preference property", "properties", mode="before")


class DecisionTraceInput(InputModel):
    input_label: ClassVar[str] = "decision"

    id: str | None = None
    title: str
    steps: list[str] = Field(default_factory=list)
    actor_entity: str | None = None
    summary: str | None = None
    rationale: str | None = None
    outcome_entity: str | None = None
    alternative_entities: list[str] = Field(default_factory=list)
    status: Status | None = None
    event_time: FactsTime = None


class Extraction(TopInputModel):
    input_label: ClassVar[str] = "facts"

    entities: list[EntityInput] = Field(default_factory=list)
    relations: list[RelationInput] = Field(default_factory=list)
    preferences: list[PreferenceInput] = Field(default_factory=list)
    decisions: list[DecisionTraceInput] = Field(default_factory=list)


LLM_TIMEOUT = 120.0
LLM_CONCURRENCY = 4
_DIRECT_PROVIDERS = frozenset(
    ("anthropic", "openai", "gemini", "google", "mistral", "xai", "deepseek", "cohere", "perplexity")
)
_KNOWN_PROVIDERS = _DIRECT_PROVIDERS | {
    "azure",
    "bedrock",
    "cerebras",
    "fireworks",
    "fireworks_ai",
    "gateway",
    "groq",
    "ollama",
    "openrouter",
    "together_ai",
    "togetherai",
    "vertex",
    "vertex_ai",
}
_SAME_PROVIDER = {"google": "gemini"}


def conflicting_prefix(provider: str, model: str, base_url: str | None) -> str | None:
    """Find a known provider prefix on a first-party provider's model that names another provider, such as gemini/x.

    Routers (openrouter, groq, together, and the like) and any provider with a base_url take vendor-prefixed
    models, so only a first-party provider without a base_url is checked, and only against a known prefix.

    @param provider (str): the configured provider.
    @param model (str): the configured model.
    @param base_url (str | None): the configured base URL.
    @return (str | None): the conflicting prefix as written in the model, or None when there is no conflict.
    """
    prefix, sep, _ = model.partition("/")
    own, other = provider.lower(), prefix.lower()
    known = sep and not base_url and own in _DIRECT_PROVIDERS and other in _KNOWN_PROVIDERS
    return prefix if known and _SAME_PROVIDER.get(own, own) != _SAME_PROVIDER.get(other, other) else None


_SECRET_MASK = "**********"


class LLMConfig(TopInputModel):
    input_label: ClassVar[str] = "llm config"

    provider: str
    model: str
    api_key: SecretStr | None = None
    base_url: str | None = None
    temperature: float = 0.0
    max_retries: int = Field(default=3, ge=0)
    timeout: float | None = Field(default=LLM_TIMEOUT, gt=0)
    concurrency: int = Field(default=LLM_CONCURRENCY, ge=1)

    @field_validator("api_key")
    @classmethod
    def _reject_masked_key(cls, value: SecretStr | None) -> SecretStr | None:
        """Reject the mask a dumped config holds in place of the key.

        @param value (SecretStr | None): the key.
        @return (SecretStr | None): the key; raises ValueError when it is the mask.
        """
        if value is not None and value.get_secret_value() == _SECRET_MASK:
            raise ValueError("the masked placeholder is not a key; pass the real key")
        return value

    @model_validator(mode="after")
    def _validate_config(self) -> "LLMConfig":
        """Validate provider routing and the model prefix when constructing the config.

        @return (LLMConfig): the config; raises ValidationError on a conflict.
        """
        from .llm.base import check_llm_config

        check_llm_config(self)
        prefix = conflicting_prefix(self.provider, self.model, self.base_url)
        if prefix is not None:
            raise ValidationError(
                f"provider {self.provider!r} conflicts with model prefix {prefix!r}",
                code="invalid_setting",
                field="provider",
            )
        return self


class PromptTemplate(InputModel):
    input_label: ClassVar[str] = "prompt"

    system: str
    user: str
    version: str


class ExtractionInstructions(InputModel):
    input_label: ClassVar[str] = "instructions"

    entities: str | None = None
    relations: str | None = None
    preferences: str | None = None
    decisions: str | None = None


class ExtractionPrompts(InputModel):
    input_label: ClassVar[str] = "prompts"

    entities: PromptTemplate | None = None
    relations: PromptTemplate | None = None
    preferences: PromptTemplate | None = None
    decisions: PromptTemplate | None = None


class ParsedDocument(BaseModel):
    text: str
    media_type: str
    metadata: dict[str, JsonValue] = Field(default_factory=dict)


class RetrievalSeed(BaseModel):
    id: str
    score: float
    entity: Entity | None = None


class Subgraph(BaseModel):
    entities: list[Entity] = Field(default_factory=list)
    relations: list[Relation] = Field(default_factory=list)
    preferences: list[Preference] = Field(default_factory=list)
    decisions: list[DecisionTrace] = Field(default_factory=list)


ContextKind = Literal["passage", "relation", "preference", "decision", "entity"]
ContextLabel = Literal["certified", "conflict", "via_hub", "reversed"]


class ContextEvidence(BaseModel):
    n: int
    kind: ContextKind
    id: str
    text: str


class ContextRecord(BaseModel):
    kind: ContextKind
    id: str
    text: str
    labels: list[ContextLabel] = Field(default_factory=list)
    n: int | None = None


class ContextData(BaseModel):
    subgraph: Subgraph
    records: list[ContextRecord]


class RelationConflict(BaseModel):
    endpoint: str
    side: Literal["from", "to"]
    type: str
    relations: list[str]


class RetrievalResult(BaseModel):
    reason: str | None = None
    query: str
    strategy: str
    seeds: list[RetrievalSeed] = Field(default_factory=list)
    subgraph: Subgraph = Field(default_factory=Subgraph)
    context: str = ""
    tiers: dict[str, str] = Field(default_factory=dict)
    hubs: list[str] = Field(default_factory=list)
    evidence: list[ContextEvidence] | None = None
    context_records: list[ContextRecord] = Field(default_factory=list)
    conflicts: list[RelationConflict] = Field(default_factory=list)
    truncated: bool = False

    @model_serializer(mode="wrap")
    def _omit_unnumbered(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        """Serialize the result, leaving out evidence when the context was not numbered and truncated when false.

        @param handler (SerializerFunctionWrapHandler): pydantic's default serializer.
        @return (dict[str, Any]): the serialized result.
        """
        data = handler(self)
        if self.evidence is None:
            data.pop("evidence", None)
        if not self.truncated:
            data.pop("truncated", None)
        return data


class UnsupportedSentence(BaseModel):
    sentence: str
    cited: list[int]
    missing: list[str]


class CitationReport(BaseModel):
    ok: bool
    unknown: list[int] = Field(default_factory=list)
    uncited: list[str] = Field(default_factory=list)
    unsupported: list[UnsupportedSentence] = Field(default_factory=list)


class SearchPassage(BaseModel):
    source_id: str
    source_version: str
    section: str = ""
    text: str


class SearchHit(BaseModel):
    kind: Literal["entity", "passage"]
    id: str
    score: float
    matched: list[str] = Field(default_factory=list)
    entity: Entity | None = None
    passage: SearchPassage | None = None


class SearchResult(BaseModel):
    reason: str | None = None
    query: str
    hits: list[SearchHit] = Field(default_factory=list)
    tiers: dict[str, str] = Field(default_factory=dict)


class EntityMatch(BaseModel):
    entity: Entity
    score: float
    matched: Literal["name", "alias", "similarity", "external_id"]


class Neighbor(BaseModel):
    entity: Entity
    distance: int


class NeighborsResult(BaseModel):
    start: Entity
    neighbors: list[Neighbor] = Field(default_factory=list)
    relations: list[Relation] = Field(default_factory=list)
    truncated: bool = False


class ImpactedEntity(BaseModel):
    entity: Entity
    distance: int
    via: Relation


class ImpactResult(BaseModel):
    start: Entity
    reached: list[ImpactedEntity] = Field(default_factory=list)
    truncated: bool = False


class ChangeImpactResult(BaseModel):
    changed: list[Entity] = Field(default_factory=list)
    reached: list[ImpactedEntity] = Field(default_factory=list)
    deleted: list[str] = Field(default_factory=list)
    notices: list[CodeNotice] = Field(default_factory=list)
    truncated: bool = False


class PathStep(BaseModel):
    relation: Relation
    direction: Literal["out", "in"]
    entity: Entity


class PathResult(BaseModel):
    start: Entity
    end: Entity
    found: bool
    steps: list[PathStep] = Field(default_factory=list)
    truncated: bool = False

    @model_serializer(mode="wrap")
    def _omit_complete(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        """Serialize the path, leaving out truncated unless a store cut a read short.

        @param handler (SerializerFunctionWrapHandler): pydantic's default serializer.
        @return (dict[str, Any]): the serialized path.
        """
        data = handler(self)
        if not self.truncated:
            data.pop("truncated", None)
        return data


class TermCoverage(BaseModel):
    term: str
    status: Literal["entity", "type", "definition", "relation", "property", "passage", "schema_only", "missing"]
    matches: list[str] = Field(default_factory=list)
    certified: bool = False


class AnswerabilityReport(BaseModel):
    question: str
    verdict: Literal["answerable", "partial", "not_answerable", "uncertain"]
    terms: list[TermCoverage] = Field(default_factory=list)
    missing: list[str] = Field(default_factory=list)
    connected: bool
    hub_only: list[list[str]] = Field(default_factory=list)
    note: str | None = None
    truncated: bool = False

    @model_serializer(mode="wrap")
    def _omit_whole(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        """Serialize the report, leaving out truncated unless it judged only the rows a question names.

        @param handler (SerializerFunctionWrapHandler): pydantic's default serializer.
        @return (dict[str, Any]): the serialized report.
        """
        data = handler(self)
        if not self.truncated:
            data.pop("truncated", None)
        return data


class LintIssue(BaseModel):
    code: Literal[
        "orphan_entity",
        "unsupported_fact",
        "stale_decision_step",
        "type_off_schema",
        "unresolved_placeholder",
        "missing_trgm_index",
    ]
    count: int
    sample: list[str] = Field(default_factory=list)


class Readiness(BaseModel):
    ready: bool
    store: str
    namespace: str
    reachable: bool
    error: str | None = None
    has_schema: bool
    counts: dict[str, int | dict[str, int]] = Field(default_factory=dict)
    lint: list[LintIssue] = Field(default_factory=list)


class NamespaceInfo(BaseModel):
    namespace: str
    entities: int
    relations: int
