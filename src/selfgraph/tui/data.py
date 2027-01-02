from __future__ import annotations

import re
import unicodedata
from collections import Counter, defaultdict, deque
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date, datetime, time, timezone
from functools import cached_property
from typing import Any

from .. import _ops
from .._ops import RelationCap
from .._serde import L_EVIDENCE, L_SOURCE_VERSION, aware, decode_source_version
from ..client import SelfGraph
from ..errors import ValidationError
from ..models import (
    ContextRecord,
    DecisionTrace,
    Entity,
    Evidence,
    EvidenceInput,
    Preference,
    Relation,
    RetrievalResult,
    SourceVersion,
)
from ..protocols import GraphPrimitives
from ..retrieval import _chunk_texts, decision_at
from ..schema import Schema, contradiction_caps
from ..studio.server import _every_relation, _source_text

_PAGE = 1000


@dataclass(frozen=True)
class Edge:
    label: str
    target: str
    out: bool = True
    relation: Relation | None = None
    mark: str = ""


@dataclass(frozen=True)
class Said:
    source: str
    version: str
    quote: str = ""


@dataclass(frozen=True)
class Case:
    side: str
    type: str
    subject: str
    relations: tuple[Relation, ...]
    limited: bool
    allowed: int = 1

    @property
    def key(self) -> tuple[str, ...]:
        return (self.side, self.type, self.subject, *sorted(r.id for r in self.relations))

    @property
    def place(self) -> tuple[str, str, str]:
        return self.side, self.type, self.subject

    def value(self, relation: Relation) -> str:
        return relation.to_entity if self.side == "from" else relation.from_entity


@dataclass
class Snapshot:
    entities: dict[str, Entity]
    relations: list[Relation]
    live: list[Relation]
    gone: list[Relation]
    decisions: dict[str, DecisionTrace]
    traces: list[DecisionTrace]
    preferences: list[Preference]
    schema: Schema | None
    generation: str | None
    held: set[str]
    code_hidden: int = 0
    as_of: date | None = None
    due: datetime | None = None
    links: Counter[str] = field(default_factory=Counter)
    cases: list[Case] = field(default_factory=list)
    clashes: list[Case] = field(default_factory=list)
    said: dict[str, list[Said]] = field(default_factory=dict)
    versions: dict[str, SourceVersion] = field(default_factory=dict)
    code: dict[str, Entity] = field(default_factory=dict)
    called: Counter[str] = field(default_factory=Counter)

    @cached_property
    def torn(self) -> dict[str, Case]:
        """The conflict each disputed fact is in, by its id."""
        return {r.id: case for case in reversed(self.cases) for r in case.relations}

    @cached_property
    def began(self) -> dict[tuple[str, str, str, date], list[tuple[int, Relation]]]:
        """The facts that began on a day, by type, side, and the entity on that side, with their place in the order."""
        found: dict[tuple[str, str, str, date], list[tuple[int, Relation]]] = defaultdict(list)
        for n, r in enumerate(self.relations):
            for side, end in (("from", r.from_entity), ("to", r.to_entity)):
                found[r.type, side, end, on(begins(r))].append((n, r))
        return found

    def name(self, id: str) -> str:
        """The name of an entity or a decision, or its id when it has none here.

        @param id (str): its id.
        @return (str): the text.
        """
        found = self.entities.get(id)
        return clean(found.name if found else id.partition(":")[2] or id)

    def sentence(self, r: Relation) -> str:
        return f"{self.name(r.from_entity)} {words(r.type)} {self.name(r.to_entity)}"

    def kind(self, id: str) -> str:
        """The type of an id, or "Decision".

        @param id (str): its id.
        @return (str): the text.
        """
        found = self.entities.get(id) or self.code.get(id)
        return clean(found.type) if found else "Decision" if id in self.decisions else ""

    def source(self, id: str) -> str:
        """The name of the first source that states a record, or "" when it has none."""
        return clean(self.said[id][0].source) if self.said.get(id) else ""


def clean(text: str) -> str:
    """Make stored text safe to draw on one line: no terminal escapes, control characters, or line breaks."""
    return "".join(c for c in " ".join(unicodedata.normalize("NFC", text).split()) if c.isprintable())


def words(name: str) -> str:
    return clean(name).lower().replace("_", " ")


def begins(r: Relation | Preference | DecisionTrace) -> datetime:
    return r.event_time or r.created_at


def on(at: datetime | date) -> date:
    """The UTC day of a time."""
    return at.astimezone(timezone.utc).date() if isinstance(at, datetime) else at


def day(at: datetime | date, long: bool = True) -> str:
    """Format a date in UTC as "9 April 2025", or in short as "09 Apr" in this year and "Apr '25" in another."""
    at = on(at)
    if long:
        return f"{at.day} {at:%B %Y}"
    return f"{at:%d %b}" if at.year == datetime.now(timezone.utc).year else f"{at:%b '%y}"


def last_moment(at: date) -> datetime:
    """The last instant of a day in UTC, which leaves out what begins at the next midnight."""
    return datetime.combine(at, time.max, timezone.utc)


def _is_code(entity: Entity | None) -> bool:
    """Whether the code index stored an entity, by the properties only it writes."""
    if entity is None:
        return False
    held = entity.properties
    return bool(
        held.get("language")
        or (entity.type == "Endpoint" and held.get("method"))
        or (entity.type == "Commit" and held.get("sha"))
    )


async def load(graph: SelfGraph, as_of: date | None = None, code: bool = False) -> Snapshot:
    """Read a namespace into memory, leaving the code index out unless asked.

    @param graph (SelfGraph): the open graph.
    @param as_of (date | None): read the facts true at the end of this day, or None for now.
    @param code (bool): keep what a code index stored.
    @return (Snapshot): the entities, relations, decisions, preferences, link counts, and conflicts.
    """
    reader = await graph._reader()
    generation = await _ops.write_generation(reader, graph.namespace)
    entities = {e.id: e async for e in graph.entities.iterate(limit=_PAGE)}
    relations = [
        r for r in await _every_relation(graph, include_invalidated=True) if not r.from_entity.startswith("callsite:")
    ]
    due = await _due(reader, graph.namespace)
    now = await graph._read_at()
    current = _ops.with_scheduled([r for r in relations if r.is_current], now, Relation)
    at = now if as_of is None else await graph._read_at(last_moment(as_of))
    live = current if as_of is None else await _every_relation(graph, at=at)
    preferences = await _ops.preferences_as_of(reader, graph.namespace, at)
    traces = [d async for d in graph.decisions.iterate(limit=_PAGE)]
    decisions = {d.id: d for d in traces}
    if as_of is not None and at is not None:
        decisions = {d.id: then for d in traces if (then := await decision_at(graph, d, at))}
    indexed = {id: entity for id, entity in entities.items() if _is_code(entity)}
    hidden = set() if code else set(indexed)
    entities = {id: e for id, e in entities.items() if id not in hidden}
    said, versions = await _sources(graph, {*indexed, *(r.id for r in relations if r.from_entity in indexed)})

    def shown(rows: list[Relation]) -> list[Relation]:
        return [r for r in rows if r.type != "CALL_SITE" and not {r.from_entity, r.to_entity} <= hidden]

    held = {(r.id, r.revision) for r in live}
    until = last_moment(as_of) if as_of else datetime.now(timezone.utc)
    found = Snapshot(
        entities=entities,
        relations=shown(relations),
        live=shown(live),
        gone=[r for r in shown(relations) if (r.id, r.revision) not in held and begins(r) <= until],
        decisions=decisions,
        traces=traces,
        preferences=preferences,
        schema=graph.schema,
        generation=generation,
        held={r.id for r in live},
        code_hidden=len(hidden),
        as_of=as_of,
        due=due,
        said=said,
        versions=versions,
        code=indexed,
        called=Counter(r.to_entity for r in relations if r.type == "CALLS" and r.is_current),
    )
    found.links = Counter(end for r in found.live for end in {r.from_entity, r.to_entity})
    found.clashes = conflicts(found.schema, shown(current), entities)
    found.cases = [] if as_of else found.clashes
    return found


async def _due(reader: GraphPrimitives, ns: str) -> datetime | None:
    """When the next planned start or end of a fact or preference comes, or None when none is ahead.

    @param reader (GraphPrimitives): the graph runner.
    @param ns (str): the namespace.
    @return (datetime | None): the time.
    """
    at = _ops.now()
    planned = (await _ops._scheduled_held(reader, ns, at, None) or {}).values()
    times = [t for group in planned for v in group for t in (v.event_time, v.invalidated_at) if t is not None]
    return min((t for t in map(aware, times) if t > at), default=None)


async def _sources(graph: SelfGraph, skip: set[str]) -> tuple[dict[str, list[Said]], dict[str, SourceVersion]]:
    """Read which sources state each record, in one pass.

    @param graph (SelfGraph): the open graph.
    @param skip (set[str]): ids to leave out.
    @return (tuple[dict[str, list[Said]], dict[str, SourceVersion]]): the sources by record id, oldest first, and the
        source versions by id.
    """
    reader, said = await graph._reader(), defaultdict(list)
    async for page in _ops.scan_nodes(reader, graph.namespace, L_EVIDENCE):
        for node in page:
            hidden = node["target_id"] in skip or node["target_id"].startswith("callsite:")
            if not hidden and not _ops.is_hand(node):
                one = Said(node["source_id"], node["source_version"], node.get("quote") or "")
                said[node["target_id"]].append((node["created_at"], one))
    pages = [page async for page in _ops.scan_nodes(reader, graph.namespace, L_SOURCE_VERSION)]
    versions = {node["id"]: decode_source_version(node) for page in pages for node in page}
    return {
        id: [one for _, one in sorted(rows, key=lambda row: (row[0], row[1].source))] for id, rows in said.items()
    }, versions


def _rules(schema: Schema | None, types: Iterable[str]) -> dict[str, tuple[str, dict[str, int] | None]]:
    """The schema's own name for each relation type and how many facts it allows at each end.

    @param schema (Schema | None): the schema.
    @param types (Iterable[str]): the stored types.
    @return (dict[str, tuple[str, dict[str, int] | None]]): by type, its name and the limit by side, from or to, or None
        in place of the limits for a type the schema does not declare.
    """
    caps = contradiction_caps(schema)
    declared = {name for r in (schema.relations if schema else ()) for name in (r.type, *r.aliases)}
    return {
        type: (cap.canonical, dict(cap.limits)) if (cap := caps.get(type)) else (type, {} if type in declared else None)
        for type in {*types}
    }


def conflicts(schema: Schema | None, live: list[Relation], entities: dict[str, Entity]) -> list[Case]:
    """Find current facts that should not all hold, by the rules Studio's Review uses.

    More facts of a type than the schema allows are a conflict. Two of a type it does not declare are a guess, made
    only when the values have one entity type and were saved at different times.

    @param schema (Schema | None): the schema, for its limits.
    @param live (list[Relation]): the current facts.
    @param entities (dict[str, Entity]): the entities by id.
    @return (list[Case]): the conflicts, the schema's first, each with its newest fact first.
    """
    rules = _rules(schema, (r.type for r in live))
    groups: dict[tuple[str, str, str], list[Relation]] = defaultdict(list)
    for r in live:
        if r.type == "RELATED_TO":
            continue
        type, limits = rules[r.type]
        for side in ["from"] if limits is None else limits:
            groups[side, type, r.from_entity if side == "from" else r.to_entity].append(r)
    found = []
    for (side, type, subject), rivals in groups.items():
        limits = rules[rivals[0].type][1]
        allowed = (limits or {}).get(side, 1)
        if len(rivals) <= allowed:
            continue
        rivals.sort(key=lambda r: (begins(r), r.created_at), reverse=True)
        limited = bool(limits)
        kinds = {e.type if (e := entities.get(r.to_entity)) else r.to_entity.partition(":")[0] for r in rivals}
        if limited or (len(kinds) == 1 and len({r.created_at for r in rivals}) == len(rivals)):
            found.append(Case(side, type, subject, tuple(rivals), limited, allowed))
    return sorted(found, key=lambda c: (not c.limited, c.subject, c.type))


def edges(snapshot: Snapshot, id: str, history: bool = False) -> list[Edge]:
    """List what an entity or a decision is joined to, for drawing around it.

    @param snapshot (Snapshot): the loaded graph.
    @param id (str): the entity or decision id.
    @param history (bool): add the facts that are no longer true.
    @return (list[Edge]): the edges, by label and then name, the retired ones last.
    """
    if decision := snapshot.decisions.get(id):
        facts = {r.id: r for r in snapshot.relations}
        found = [Edge("decided", decision.actor_entity, out=False)] if decision.actor_entity else []
        found += [Edge("chose", decision.outcome_entity)] if decision.outcome_entity else []
        found += [Edge("passed over", other) for other in decision.alternative_entities]
        for step in decision.steps:
            fact = facts.get(step.relation_id)
            stale = step.relation_id not in snapshot.held
            label = f"based on {words(fact.type)}" if fact else "based on"
            found.append(Edge(label, step.from_entity, out=False, relation=fact, mark="gone" if stale else ""))
        return found
    rows = [(r, "conflict" if r.id in snapshot.torn else "certified" if r.certified_by else "") for r in snapshot.live]
    if history:
        rows += [(r, "gone") for r in snapshot.gone]
    found = [
        Edge(words(r.type), r.to_entity if r.from_entity == id else r.from_entity, r.from_entity == id, r, mark)
        for r, mark in rows
        if id in (r.from_entity, r.to_entity)
    ]
    for p in snapshot.preferences:
        verb = "avoids" if p.stance == "disinterest" else "prefers"
        if id in (p.subject_entity, p.value_entity):
            out = p.subject_entity == id
            found.append(Edge(f"{verb} for {words(p.key)}", p.value_entity if out else p.subject_entity, out))
    for d in snapshot.decisions.values():
        for label, targets in (("chosen in", [d.outcome_entity]), ("passed over in", d.alternative_entities)):
            found += [Edge(label, d.id) for target in targets if target == id]
        found += [Edge("decided", d.id)] if d.actor_entity == id else []
    return sorted(found, key=lambda e: (e.mark == "gone", e.label, snapshot.name(e.target)))


def cleanup(snapshot: Snapshot) -> list[tuple[str, str, list[tuple[str, str]]]]:
    """Find what can make an answer unsafe without two facts disagreeing.

    @param snapshot (Snapshot): the loaded graph.
    @return (list[tuple[str, str, list[tuple[str, str]]]]): each problem's name, why it matters, and its items as the
        id to open and the text to show.
    """
    unsourced = [(r.from_entity, snapshot.sentence(r)) for r in snapshot.live if not r.source_count]
    stale = [
        (d.id, clean(d.title))
        for d in snapshot.decisions.values()
        if d.status != "reversed" and any(s.relation_id not in snapshot.held for s in d.steps)
    ]
    unknown = [(e.id, clean(e.name)) for e in snapshot.entities.values() if e.placeholder]
    found = [
        ("Facts with no source", "An agent has nothing to cite for these.", unsourced),
        ("Decisions on old facts", "A fact each was based on is no longer true.", stale),
        ("Names never described", "A fact names each, but nothing saved it.", unknown),
    ]
    return [row for row in found if row[2]]


async def settle(graph: SelfGraph, keep: Sequence[Relation], case: Case, by: str) -> None:
    """Keep the true facts of a conflict: certify them, end the older ones when they began, and delete the others.

    @param graph (SelfGraph): the open graph.
    @param keep (Sequence[Relation]): the facts that are true now, as many as the place holds.
    @param case (Case): the conflict.
    @param by (str): who decided.
    @return (None): nothing.
    """
    await settle_as(graph, keep, *fates(keep, case), by=by)


async def settle_as(
    graph: SelfGraph,
    keep: Sequence[Relation],
    retired: Sequence[Relation],
    deleted: Sequence[Relation],
    by: str | None = None,
    evidence: Iterable[EvidenceInput] | None = None,
) -> None:
    """Keep, end, and delete facts in one write, or none of them when one changed since it was read.

    @param graph (SelfGraph): the open graph.
    @param keep (Sequence[Relation]): the facts to keep.
    @param retired (Sequence[Relation]): the facts that end when the newest kept one began.
    @param deleted (Sequence[Relation]): the facts to delete.
    @param by (str | None): who certifies the kept facts, or None to leave them as they are.
    @param evidence (Iterable[EvidenceInput] | None): evidence for the ends.
    @return (None): nothing; raises ValidationError when a fact changed.
    """
    cited = None if evidence is None else graph.relations._evidence(evidence)
    await graph._ensure_ready()
    await graph._write(_settle, keep, retired, deleted, by, cited, graph._caps())


async def _settle(
    tx: GraphPrimitives,
    ns: str,
    keep: Sequence[Relation],
    retired: Sequence[Relation],
    deleted: Sequence[Relation],
    by: str | None,
    evidence: list[Evidence] | None,
    caps: Mapping[str, RelationCap] | None,
) -> None:
    """Check every fact of a conflict against the store, then write what settles it (see settle_as)."""
    at = _ops.now()
    for r in (*keep, *retired, *deleted):
        held = _ops.version_as_of(await _ops.list_relation_versions(tx, ns, r.id, newest_first=True), _ops.AsOf(at))
        if held is None or _stamp(held) != _stamp(r):
            raise ValidationError("a fact changed while you were deciding, so nothing was settled", field="keep")
    for r in keep if by else ():
        await _ops.certify_relation(tx, ns, r.id, by, at)
    for r in retired:
        await _ops.end_relation(tx, ns, r.id, max(map(begins, keep)), evidence)
    for r in deleted:
        await _ops.delete_relation(tx, ns, r.id, caps)


def _stamp(r: Relation) -> dict[str, Any]:
    """What a fact says and how it is held, since a correction or a certification adds no version."""
    return r.model_dump(exclude={"warnings", "outcome", "relevance", "relevance_at"})


def fates(keep: Sequence[Relation], case: Case) -> tuple[list[Relation], list[Relation]]:
    """Split a conflict's other facts into those that began before the newest kept one, and the rest."""
    others, start = [r for r in case.relations if r not in keep], max(map(begins, keep))
    return [r for r in others if begins(r) < start], [r for r in others if begins(r) >= start]


@dataclass
class Write:
    at: date
    title: str
    source: str
    version: str
    facts: list[Relation]
    decisions: list[DecisionTrace]
    preferences: list[Preference]

    @property
    def size(self) -> int:
        return len(self.facts) + len(self.preferences)


def history(snapshot: Snapshot) -> list[Write]:
    """Group every fact and decision begun by the day read by the source that brought it, or by when it was saved.

    @param snapshot (Snapshot): the loaded graph.
    @return (list[Write]): the writes, newest first.
    """
    groups: dict[tuple[str, str], list[Any]] = defaultdict(list)
    for record in (*snapshot.relations, *snapshot.preferences, *snapshot.traces):
        if snapshot.as_of and on(begins(record)) > snapshot.as_of:
            continue
        first = snapshot.said.get(record.id, [None])[0]
        saved = record.created_at.isoformat()
        groups[
            (first.source, first.version if first.version in snapshot.versions else saved) if first else ("", saved)
        ].append(record)
    found = []
    for (source, version), records in groups.items():
        facts = [r for r in records if isinstance(r, Relation)]
        decisions = [r for r in records if isinstance(r, DecisionTrace)]
        likes = [r for r in records if isinstance(r, Preference)]
        held = snapshot.versions.get(version)
        starts = [begins(r) for r in records]
        at = on(held.event_time if held and held.event_time else max(starts))
        title = held.metadata.get("title") if held else None
        if decisions:
            title = decisions[0].title
        elif not isinstance(title, str) or not title.strip():
            title = snapshot.sentence(facts[0]) if facts else likes_text(snapshot, likes[0])
        found.append(Write(at, clean(title), clean(source), version if held else "", facts, decisions, likes))
    return sorted(found, key=lambda w: (w.at, w.source), reverse=True)


def likes_text(snapshot: Snapshot, p: Preference) -> str:
    """Say a preference as a sentence.

    @param snapshot (Snapshot): the loaded graph.
    @param p (Preference): the preference.
    @return (str): the text.
    """
    verb = "avoids" if p.stance == "disinterest" else "prefers"
    return f"{snapshot.name(p.subject_entity)} {verb} {snapshot.name(p.value_entity)} for {words(p.key)}"


def rival(snapshot: Snapshot, r: Relation) -> tuple[Case, Relation] | None:
    """The conflict a fact is in and the newest other fact of it, or None."""
    case = snapshot.torn.get(r.id)
    return (case, next(x for x in case.relations if x.id != r.id)) if case else None


def also(snapshot: Snapshot, case: Case, other: Relation) -> str:
    """Say what else a conflict holds, such as "Priya Castellanos does too, since 2 May 2025"."""
    name = snapshot.name(case.value(other))
    return f"{f'{name} does too' if case.side == 'to' else f'also {name}'}, since {day(begins(other))}"


def replacement(snapshot: Snapshot, r: Relation) -> Relation | None:
    """The fact that began when a retired one ended, in the same place."""
    if r.invalidated_at is None:
        return None
    at = on(r.invalidated_at)
    ends = (("from", r.from_entity), ("to", r.to_entity))
    same = [hit for end in ends for hit in snapshot.began.get((r.type, *end, at), ()) if hit[1].id != r.id]
    return min(same, key=lambda hit: hit[0], default=(0, None))[1]


@dataclass(frozen=True)
class Slot:
    label: str
    spans: tuple[tuple[str, date, date | None, Relation | None], ...]
    case: Case | None = None


def slots(snapshot: Snapshot) -> list[Slot]:
    """What each place in the graph held over time, the ones that changed first.

    @param snapshot (Snapshot): the loaded graph.
    @return (list[Slot]): the places, each with its values, when they began, and when they ended.
    """
    rules = _rules(snapshot.schema, (r.type for r in snapshot.relations))
    groups: dict[tuple[str, str, str], list[Relation]] = defaultdict(list)
    for r in snapshot.relations:
        type, limits = rules[r.type]
        for side in limits or ["from"]:
            groups[side, type, r.from_entity if side == "from" else r.to_entity].append(r)
    cases = {c.place: c for c in snapshot.clashes}
    found = []
    for (side, type, subject), rows in groups.items():
        case = cases.get((side, type, subject))
        rows.sort(key=begins)
        name = snapshot.name(subject)
        label = f"{name} {words(type)}" if side == "from" else f"who {words(type)} {name}"
        spans = tuple(
            (
                snapshot.name(r.to_entity if side == "from" else r.from_entity),
                on(begins(r)),
                on(r.invalidated_at) if r.invalidated_at else None,
                r,
            )
            for r in rows
        )
        moved = case is not None or any(r.invalidated_at for r in rows)
        found.append((not moved, spans[0][1], Slot(label, spans, case)))
    for d in snapshot.traces:
        if d.status_history:
            stops = [on(begins(d)), *(on(c.at) for c in d.status_history)]
            names = [*(c.status for c in d.status_history), d.status]
            ends = [*stops[1:], None]
            spans = tuple((n, a, b, None) for n, a, b in zip(names, stops, ends, strict=True))
            found.append((False, stops[0], Slot(clean(d.title), spans)))
    return [slot for *_, slot in sorted(found, key=lambda row: (row[0], row[1], row[2].label))]


@dataclass(frozen=True)
class Map:
    type: str
    stations: dict[str, tuple[int, float]]
    lines: list[tuple[str, str]]
    under: dict[str, str]
    trips: list[Trip]
    left: int = 0


@dataclass(frozen=True)
class Trip:
    id: str
    stops: tuple[str, ...]
    says: str


def _chain(lines: Iterable[tuple[str, str]]) -> int:
    """How many ids both end one line and start another, so how much of a chain the lines make.

    @param lines (Iterable[tuple[str, str]]): pairs of ids.
    @return (int): the number.
    """
    pairs = list(lines)
    return len({a for a, _ in pairs} & {b for _, b in pairs})


def map_types(snapshot: Snapshot) -> list[str]:
    """The relation types that join things in chains, the best to draw as a map first."""
    by_type: dict[str, set[tuple[str, str]]] = defaultdict(set)
    for r in snapshot.live:
        if r.from_entity != r.to_entity:
            by_type[r.type].add((r.from_entity, r.to_entity))
    ranked = sorted(by_type, key=lambda t: (-min(_chain(by_type[t]), 6), -len(by_type[t]), t))
    return [t for t in ranked if len(by_type[t]) > 1]


def layout(snapshot: Snapshot, type: str, most: int) -> Map:
    """Lay one relation type out as stations in columns, each to the right of what points at it.

    @param snapshot (Snapshot): the loaded graph.
    @param type (str): the relation type.
    @param most (int): the most stations to draw, the busiest kept.
    @return (Map): each station's column and its place in the column from 0 to 1, the lines, what is written under
        each, and what travels over the map.
    """
    lines = sorted(
        {(r.from_entity, r.to_entity) for r in snapshot.live if r.type == type and r.from_entity != r.to_entity}
    )
    busy = Counter(end for line in lines for end in line)
    keep = {id for id, _ in sorted(busy.items(), key=lambda item: (-item[1], item[0]))[:most]}
    lines = [(a, b) for a, b in lines if a in keep and b in keep]
    out: dict[str, list[str]] = defaultdict(list)
    for a, b in lines:
        out[a].append(b)
    column = dict.fromkeys(sorted({end for line in lines for end in line}), 0)
    for _ in range(min(len(column), 5)):
        for a, b in lines:
            if a not in _after(out, b):
                column[b] = max(column[b], min(4, column[a] + 1))
    ranks: dict[int, list[str]] = defaultdict(list)
    for id, x in column.items():
        ranks[x].append(id)
    joined: dict[str, set[str]] = defaultdict(set)
    for a, b in lines:
        joined[a].add(b)
        joined[b].add(a)
    place = {id: (n + 1) / (len(row) + 1) for row in ranks.values() for n, id in enumerate(row)}
    for _ in range(8):
        for row in ranks.values():
            row.sort(key=lambda id: (sum(place[n] for n in joined[id]) / max(1, len(joined[id])), id))
            place |= {id: (n + 1) / (len(row) + 1) for n, id in enumerate(row)}
    return Map(
        type,
        {id: (x, place[id]) for id, x in column.items()},
        lines,
        _captions(snapshot, set(column), type),
        _trips(snapshot, set(column), type),
        max(0, len(busy) - len(column)),
    )


def _after(out: dict[str, list[str]], start: str) -> set[str]:
    """Every id that can be reached from one.

    @param out (dict[str, list[str]]): what each id leads to.
    @param start (str): where to start.
    @return (set[str]): the ids.
    """
    seen, queue = set(), deque([start])
    while queue:
        for id in out.get(queue.popleft(), ()):
            if id not in seen:
                seen.add(id)
                queue.append(id)
    return seen


def _captions(snapshot: Snapshot, stations: set[str], type: str) -> dict[str, str]:
    """What to write under each station: the one fact most of them share, such as their team, else their type."""
    found: dict[tuple[str, bool], dict[str, set[str]]] = defaultdict(lambda: defaultdict(set))
    for r in snapshot.live:
        if r.type != type:
            for id, other, out in ((r.from_entity, r.to_entity, True), (r.to_entity, r.from_entity, False)):
                if id in stations and other not in stations:
                    found[r.type, out][id].add(other)
    single = [{id: next(iter(o)) for id, o in by.items() if len(o) == 1} for by in found.values()]
    best = max(single, key=len, default={})
    if len(best) * 2 < len(stations):
        best = {}
    return {id: snapshot.name(best[id]) if id in best else snapshot.kind(id) for id in stations}


def _trips(snapshot: Snapshot, stations: set[str], type: str) -> list[Trip]:
    """What touches two or more stations in more than one way, such as an incident that began at one and hit another."""
    touched: dict[str, list[Relation]] = defaultdict(list)
    out: dict[str, list[Relation]] = defaultdict(list)
    for r in snapshot.live:
        out[r.from_entity].append(r)
        ends = {r.from_entity, r.to_entity}
        if r.type != type and len(ends) == 2 and len(ends & stations) == 1:
            touched[next(iter(ends - stations))].append(r)
    found = []
    for id, rows in touched.items():
        by_type = Counter(r.type for r in out[id])
        rows.sort(key=lambda r: (by_type[r.type], r.type, r.to_entity))
        stops = tuple(dict.fromkeys(next(iter({r.from_entity, r.to_entity} & stations)) for r in rows))
        if len(stops) < 2 or len({r.type for r in rows}) < 2 or any(r.from_entity != id for r in rows):
            continue
        parts = []
        for verb in dict.fromkeys(r.type for r in rows):
            also = {r.to_entity for r in out[id] if r.type == verb}
            order = [s for s in stops if s in also] + sorted(also - set(stops))
            parts.append(f"{words(verb)} {listed([snapshot.name(x) for x in order])}")
        found.append((max(begins(r) for r in rows), Trip(id, stops, f"{snapshot.name(id)} {', '.join(parts)}.")))
    return [trip for _, trip in sorted(found, key=lambda row: (row[0], row[1].id))]


def listed(names: list[str]) -> str:
    return " and ".join([", ".join(names[:-1]), names[-1]] if len(names) > 1 else names)


def route(pairs: Iterable[tuple[str, str]], start: str, end: str) -> list[str]:
    """The shortest way between two ids over pairs walked either way, or an empty list."""
    joined: dict[str, set[str]] = defaultdict(set)
    for a, b in pairs:
        joined[a].add(b)
        joined[b].add(a)
    came, queue = {start: ""}, deque([start])
    while queue and end not in came:
        here = queue.popleft()
        for id in sorted(joined[here]):
            if id not in came:
                came[id] = here
                queue.append(id)
    path = [end] if end in came else []
    while path and path[-1] != start:
        path.append(came[path[-1]])
    return path[::-1]


@dataclass(frozen=True)
class Reach:
    start: str
    hops: list[list[tuple[str, str]]]
    code: bool
    cut: bool = False

    @property
    def total(self) -> int:
        return sum(map(len, self.hops))


async def reach(graph: SelfGraph, snapshot: Snapshot, id: str) -> Reach:
    """What a thing reaches, by how many hops away: a function's callers, else whatever its facts lead to.

    @param graph (SelfGraph): the open graph.
    @param snapshot (Snapshot): the loaded graph.
    @param id (str): where to start.
    @return (Reach): each hop's ids, each with the id it was reached from.
    """
    hops: dict[int, list[tuple[str, str]]] = defaultdict(list)
    if id in snapshot.code:
        found = await graph.code.impact(id, limit=2000)
        for item in found.reached:
            ends = {item.via.from_entity, item.via.to_entity} - {item.entity.id}
            hops[item.distance].append((item.entity.id, next(iter(ends), id)))
        return Reach(id, [hops[n] for n in sorted(hops)], True, found.truncated)
    joined: dict[str, set[str]] = defaultdict(set)
    for r in snapshot.live:
        joined[r.from_entity].add(r.to_entity)
        joined[r.to_entity].add(r.from_entity)
    depth, queue = {id: 0}, deque([id])
    while queue:
        here = queue.popleft()
        for other in sorted(joined[here] - depth.keys()):
            depth[other] = depth[here] + 1
            hops[depth[other]].append((other, here))
            queue.append(other)
    return Reach(id, [hops[n] for n in sorted(hops)], False)


@dataclass(frozen=True)
class Claim:
    text: str
    source: str
    version: str
    lines: tuple[str, ...]
    at: tuple[int, int]


@dataclass
class Proof:
    question: str
    verdict: str
    missing: list[str]
    decision: DecisionTrace | None
    claims: list[Claim]
    facts: int
    context: str


_SMALL_WORDS = (
    "a an and are as at be because but by did do does for from had has have how in is it its of on or our so that "
    "the their them then there they this to was we were what when where which who why will with would"
)
_STOP = frozenset(_SMALL_WORDS.split())


def terms(text: str) -> set[str]:
    """The words of a text that carry meaning, without their endings."""
    found = set(re.findall(r"[^\W_]+", text.casefold())) - _STOP
    return {re.sub(r"(?<=\w{4})(ing|ed|es|s)$", "", word) for word in found}


async def texts(graph: SelfGraph, versions: list[str]) -> dict[str, str]:
    """The whole text of source versions, by id."""
    await graph._reader()
    read: dict[str, dict] = {}
    found = await _chunk_texts(graph, graph.namespace, versions, read)
    return {id: _source_text([read[chunk] for *_, chunk in chunks]) for id, chunks in found.items()}


def sentences(text: str) -> list[str]:
    """Split a source text into sentences, joining wrapped lines but not paragraphs or list items."""
    parts = re.split(r"\n\s*\n|\n(?=\s*(?:[-*#>]|\d+\.|\w[\w ]{0,20}: ))", text)
    joined = (clean(part).lstrip("#->* ") for part in parts)
    return [line for part in joined for line in re.split(r"(?<=[.!?])\s+", part) if line]


async def quote(graph: SelfGraph, snapshot: Snapshot, r: Relation) -> tuple[str, str] | None:
    """Read what the first source of a fact says.

    @param graph (SelfGraph): the open graph.
    @param snapshot (Snapshot): the loaded graph.
    @param r (Relation): the fact.
    @return (tuple[str, str] | None): the saved quote, else the sentence of the source that names both ends, or "", and
        the source id; None when no source is saved.
    """
    if not (said := snapshot.said.get(r.id)):
        return None
    first = said[0]
    if first.quote:
        return clean(first.quote), clean(first.source)
    held = sentences((await texts(graph, [first.version])).get(first.version, ""))
    at = _naming(snapshot, r, held)
    return (held[at] if at is not None else ""), clean(first.source)


def _naming(snapshot: Snapshot, r: Relation, held: list[str]) -> int | None:
    """Which sentence names both ends of a fact: the most of their words, then of its type's; or None."""
    ends = [terms(snapshot.name(end)) for end in (r.from_entity, r.to_entity)]
    verb, scored = terms(words(r.type)), []
    for i, line in enumerate(held):
        said = terms(line)
        found = [len(end & said) for end in ends]
        if all(found):
            scored.append((-sum(found), -len(verb & said), i))
    return min(scored)[-1] if scored else None


def _claims(rationale: str) -> list[str]:
    """Split a decision's reason into claims short enough to point at a source each."""
    found = []
    for line in sentences(rationale):
        head, mid, tail = line.partition(" and ") if len(line) > 60 else (line, "", "")
        found += [head, f"and {tail}"] if mid and min(len(terms(head)), len(terms(tail))) > 2 else [line]
    return found


async def prove(
    graph: SelfGraph, snapshot: Snapshot, question: str, most: int = 4, result: RetrievalResult | None = None
) -> Proof:
    """Answer a question with claims that each point at the sentence of a source.

    @param graph (SelfGraph): the open graph.
    @param snapshot (Snapshot): the loaded graph.
    @param question (str): the question.
    @param most (int): the most claims to make.
    @param result (RetrievalResult | None): what the question already retrieved, or None to retrieve it.
    @return (Proof): the decision the question is about, if one is, and its reasons, else the facts found.
    """
    as_of = None if snapshot.as_of is None else last_moment(snapshot.as_of)
    report = await graph.check_answerable(question, as_of=as_of)
    result = result or await graph.retrieve(question, as_of=as_of)
    records = result.context_records
    asked, facts = terms(question), {r.id: r for r in snapshot.live}
    rows = [facts[record.id] for record in records if record.id in facts]
    decision = max(snapshot.decisions.values(), key=lambda d: (len(asked & terms(d.title)), begins(d)), default=None)
    if decision is None or len(asked & terms(decision.title)) < min(2, len(asked)):
        decision = None
    claims: list[Claim] = []
    if decision:
        claims = await _reasons(graph, snapshot, decision, records, most)
    if not claims:
        rows.sort(key=lambda r: -len(asked & terms(snapshot.sentence(r))))
        claims = await _stated(graph, snapshot, rows[:most])
        decision = None
    missing = [clean(t.term) for t in report.terms if t.status == "missing"]
    return Proof(clean(question), report.verdict, missing, decision, claims, len(rows), result.context)


async def _stated(graph: SelfGraph, snapshot: Snapshot, rows: list[Relation]) -> list[Claim]:
    """Turn facts into claims, each at the sentence of its first source that names both ends."""
    first = {r.id: snapshot.said[r.id][0] for r in rows if snapshot.said.get(r.id)}
    held = await texts(graph, sorted({said.version for said in first.values()}))
    claims = []
    for r in rows:
        said = first.get(r.id)
        lines = tuple(sentences(held.get(said.version, ""))) if said else ()
        if said and said.quote:
            lines, at = (clean(said.quote),), 0
        else:
            at = _naming(snapshot, r, list(lines))
        since = f"{snapshot.sentence(r)}, since {day(begins(r))}."
        source = (said.source, said.version) if said else ("", "")
        claims.append(Claim(since, *source, lines if at is not None else (), (at or 0, 1)))
    return claims


async def _reasons(
    graph: SelfGraph, snapshot: Snapshot, decision: DecisionTrace, records: list[ContextRecord], most: int
) -> list[Claim]:
    """Point each reason of a decision at the source sentence that shares the most words with it.

    @param graph (SelfGraph): the open graph.
    @param snapshot (Snapshot): the loaded graph.
    @param decision (DecisionTrace): the decision.
    @param records (list[ContextRecord]): what the question found, whose sources are searched too.
    @param most (int): the most claims to make.
    @return (list[Claim]): the reasons, with no source where none says enough of it.
    """
    known = [
        s.version for id in (decision.id, *(s.relation_id for s in decision.steps)) for s in snapshot.said.get(id, [])
    ]
    known += [s.version for record in records for s in snapshot.said.get(record.id, [])]
    about = {decision.actor_entity, *decision.alternative_entities, *(s.from_entity for s in decision.steps)} - {None}
    known += [
        s.version for r in snapshot.live if {r.from_entity, r.to_entity} & about for s in snapshot.said.get(r.id, [])
    ]
    named = {v.id: v for v in snapshot.versions.values()}
    versions = [v for v in dict.fromkeys([*known, *sorted(named)]) if v in named][:60]
    held = {id: sentences(text) for id, text in (await texts(graph, versions)).items()}
    claims, used = [], Counter()
    for text in _claims(decision.rationale or decision.summary or "")[:most]:
        wanted, best = terms(text), (0.0, "", 0)
        for version, lines in held.items():
            for i, line in enumerate(lines):
                share = len(wanted & terms(line)) / max(1, len(wanted))
                best = max(best, (share - 0.12 * used[version], version, -i))
        score, version, at = best
        if score < 0.5:
            claims.append(Claim(text, "", "", (), (0, 0)))
            continue
        used[version] += 1
        claims.append(Claim(text, named[version].source_id, version, tuple(held[version]), (-at, 1)))
    return claims
