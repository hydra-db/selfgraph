from __future__ import annotations

import logging
from datetime import datetime, timedelta
from functools import partial
from typing import Any, Literal

from typing_extensions import Unpack

from .. import _maintenance as _m
from .. import _ops, resolution
from .. import ids as _ids
from .._serde import aware, json_iso, to_iso
from .._serde import now as _now
from ..errors import DECAY_HINT, ValidationError
from ..ids import normalize_rel_type
from ..models import (
    DecayResult,
    DedupeGroup,
    DedupeResult,
    DeleteResult,
    DuplicateEntityGroup,
    Entity,
    InsertWarning,
    MigrateAttributesResult,
    PruneResult,
    Relation,
    RenameTypeResult,
    _NoOptions,
    check_options,
)
from ..schema import _relation_index, canonical_entity_type, canonical_relation_type
from ._common import Resource

__all__ = ["Maintenance"]

_log = logging.getLogger("selfgraph")
_SKEW = timedelta(minutes=1)
_UNSCORED = f"no items have a relevance score yet; {DECAY_HINT}"
_SURVIVOR_RULE = (
    "each group keeps its lowest relation id as the survivor and only the survivor's version history; "
    "every version of each duplicate is deleted (versions_lost)"
)


def _require_not_future(name: str, at: datetime, action: str) -> None:
    """Reject a reference time more than one minute ahead of now, allowing for clock skew.

    @param name (str): the argument name for the error message.
    @param at (datetime): the timezone-aware reference time.
    @param action (str): what the operation does relative to the time, for the error message.
    @return (None): nothing; raises ValidationError otherwise.
    """
    if at > _now() + _SKEW:
        raise ValidationError(f"{name} {json_iso(at)} is in the future; {action} a past or present time")


class Maintenance(Resource):
    async def decay(
        self,
        *,
        half_life_days: float = 30,
        now: datetime | str | None = None,
        dry_run: bool = True,
        **options: Unpack[_NoOptions],
    ) -> DecayResult:
        """Score every entity and current relation by recency and frequency and store it as relevance.

        relevance = recency * (1 + frequency) / 2, rounded to six decimals, where
        recency = 0.5 ** (age_days / half_life_days) from the latest of created_at, updated_at, and
        event_time, and frequency = n / (n + 1) with n = source_count, plus degree (current relations
        touching it) for an entity. With dry_run=False, scores are written in place with relevance_at,
        without a new version and without touching user properties. Nothing is deleted; rerunning with
        the same now writes nothing.

        @param half_life_days (float): the days after which recency halves.
        @param now (datetime | str | None): the reference time, or None for the current time; at most one minute ahead.
        @param dry_run (bool): compute the scores without writing them; True by default.
        @return (DecayResult): the score per entity and relation id and how many were written.
        """
        check_options("maintenance.decay", options, ["half_life_days", "now", "dry_run"])
        _m.require_number("half_life_days", half_life_days, positive=True)
        now = _ops.parse_time(now, "now")
        _ops._require_bool("dry_run", dry_run)
        at = aware(now) if now is not None else _now()
        _require_not_future("now", at, "decay scores items as of")
        ns = self._c.namespace
        reader = await self._c._reader()
        relations = await _m.scan_relations(reader, ns)
        degree: dict[str, int] = {}
        for rel in relations:
            for eid in {rel.from_entity, rel.to_entity}:
                degree[eid] = degree.get(eid, 0) + 1
        rel_scores = {
            r.id: _m.relevance_score((r.created_at, r.event_time), at, half_life_days, r.source_count)
            for r in relations
        }
        entities = await _m.scan_entities(reader, ns)
        ent_scores = {
            e.id: _m.relevance_score(
                (e.created_at, e.updated_at), at, half_life_days, e.source_count + degree.get(e.id, 0)
            )
            for e in entities
        }
        result = DecayResult(
            dry_run=dry_run, half_life_days=half_life_days, now=at, entities=ent_scores, relations=rel_scores
        )
        if dry_run:
            return result
        stamp = to_iso(at)
        stale_entities = [e.id for e in entities if (e.relevance, to_iso(e.relevance_at)) != (ent_scores[e.id], stamp)]
        stale_relations = [r for r in relations if (r.relevance, to_iso(r.relevance_at)) != (rel_scores[r.id], stamp)]
        for batch in _ops._batches(stale_entities):
            scores = {eid: ent_scores[eid] for eid in batch}
            result.updated_entities += await self._c._write(_m.write_entity_relevance, scores, at)
        for batch in _ops._batches(stale_relations):
            scores = {r.id: rel_scores[r.id] for r in batch}
            result.updated_relations += await self._c._write(_m.write_relation_relevance, batch, scores, at)
        return result

    async def prune(
        self,
        *,
        min_relevance: float | None = None,
        older_than: datetime | str | None = None,
        types: list[str] | None = None,
        relation_types: list[str] | None = None,
        include_certified: bool = False,
        dry_run: bool = True,
        **options: Unpack[_NoOptions],
    ) -> PruneResult:
        """Remove entities and current relations that are below a relevance or older than a time.

        Every given criterion must hold. An item never scored by decay has no relevance and never
        matches min_relevance. types narrows the entities to these entity types and relation_types the
        relations to these relation types; neither is a criterion on its own. Given only one of them, the
        other kind is not matched directly, so types alone removes no relation except those of a removed
        entity, and relation_types alone removes no entity. Removal goes through the normal deletes, so a
        removed entity takes its relations, evidence, preferences, and decisions with it; those cascaded
        relations are listed too. Only current relations are matched: a relation a contradiction invalidated stays
        as history unless its entity is removed, which deletes every version. Removal runs in batches
        of up to 1000 ids per transaction. A certified relation, and each entity it connects, is kept and listed in
        certified unless include_certified is set. merge_ids lists the live merge records a removed entity takes with
        it, whose unmerge is then lost.

        @param min_relevance (float | None): remove items whose relevance is below this.
        @param older_than (datetime | str | None): remove items whose latest timestamp is before this; at most one
            minute ahead.
        @param types (list[str] | None): only consider entities of these types, ignoring letter case; with a
            schema, an alias matches its type.
        @param relation_types (list[str] | None): only consider relations of these types.
        @param include_certified (bool): also remove certified relations and the entities they connect.
        @param dry_run (bool): list what would be removed without removing it; True by default.
        @return (PruneResult): the entity and relation ids removed, or that would be, the certified relations kept,
            the merge records lost, and delete counts (no deleted block on a dry run); with min_relevance and nothing
            scored yet, a note says to run decay first.
        """
        check_options(
            "maintenance.prune",
            options,
            ["min_relevance", "older_than", "types", "relation_types", "include_certified", "dry_run"],
        )
        if min_relevance is not None:
            _m.require_number("min_relevance", min_relevance, upper=1)
        older_than = _ops.parse_time(older_than, "older_than")
        cutoff = None if older_than is None else aware(older_than)
        if cutoff is not None:
            _require_not_future("older_than", cutoff, "prune removes items older than")
        for name, value in (("types", types), ("relation_types", relation_types)):
            if value is not None:
                _ops._require_list(name, value)
        _ops._require_bool("include_certified", include_certified)
        _ops._require_bool("dry_run", dry_run)
        if min_relevance is None and older_than is None:
            raise ValidationError("prune needs min_relevance or older_than; types and relation_types only narrow them")
        narrowed = types is not None or relation_types is not None
        type_key = partial(_ops.entity_type_key, canonical=partial(canonical_entity_type, schema=self._c.schema))
        entity_types = {type_key(t) for t in types or ()} if narrowed else None
        rel_types = (
            {normalize_rel_type(canonical_relation_type(t, self._c.schema)) for t in relation_types or ()}
            if narrowed
            else None
        )

        def matches(relevance: float | None, stamps: tuple, kind: str, allowed: set[str] | None) -> bool:
            if allowed is not None and kind not in allowed:
                return False
            if min_relevance is not None and (relevance is None or relevance >= min_relevance):
                return False
            return cutoff is None or _m.epoch_ms(_m.latest(stamps)) < _m.epoch_ms(cutoff)

        def entity_matches(e: Entity) -> bool:
            return matches(e.relevance, (e.created_at, e.updated_at), type_key(e.type), entity_types)

        def relation_matches(r: Relation) -> bool:
            return matches(r.relevance, (r.created_at, r.event_time), r.type, rel_types)

        ns = self._c.namespace
        reader = await self._c._reader()
        relations = await _m.scan_relations(reader, ns)
        entities = await _m.scan_entities(reader, ns)
        hit = {e.id for e in entities if entity_matches(e)}
        hit_rels = {r.id for r in relations if relation_matches(r)}
        certified = [] if include_certified else [r for r in relations if r.certified_at is not None]
        kept = {r.id for r in certified}
        doomed = sorted(hit - {eid for r in certified for eid in (r.from_entity, r.to_entity)})
        gone = set(doomed)
        cascaded = {r.id for r in relations if r.from_entity in gone or r.to_entity in gone}
        direct = sorted(r.id for r in relations if r.id in hit_rels and r.id not in cascaded and r.id not in kept)
        merges = await _m.scan_live_merges(reader, ns)
        result = PruneResult(
            dry_run=dry_run,
            entity_ids=doomed,
            relation_ids=sorted(cascaded | set(direct)),
            certified=sorted(r.id for r in certified if r.id in hit_rels or r.from_entity in hit or r.to_entity in hit),
            merge_ids=[m["id"] for m in merges if gone & {m["survivor_id"], m["absorbed_id"]}],
        )
        if min_relevance is not None and all(item.relevance is None for item in (*entities, *relations)):
            result.note = _UNSCORED
        if dry_run:
            return result
        counts = dict(_ops._NO_DELETES)
        removed: list[str] = []
        taken: set[str] = set()
        merged: set[str] = set()
        kept_now = set(result.certified)
        for op, ids, still in (
            (_m.prune_entities, doomed, entity_matches),
            (_m.prune_relations, direct, relation_matches),
        ):
            for batch in _ops._batches(ids):
                done = await self._c._write(op, batch, still, include_certified, self._c._caps())
                _m.add_counts(counts, done.counts)
                removed += done.entity_ids
                taken.update(done.relation_ids)
                merged.update(done.merge_ids)
                kept_now.update(done.certified)
        result.entity_ids = sorted(removed)
        result.relation_ids = sorted(taken)
        result.certified = sorted(kept_now)
        result.merge_ids = sorted(merged)
        result.deleted = DeleteResult(**counts)
        _log.info(
            "pruned %d entities and %d relations in namespace %r (min_relevance=%s, older_than=%s, types=%s, "
            "relation_types=%s)",
            len(result.entity_ids),
            len(result.relation_ids),
            ns,
            min_relevance,
            json_iso(cutoff),
            types,
            relation_types,
        )
        return result

    async def dedupe_relations(self, *, dry_run: bool = True, **options: Unpack[_NoOptions]) -> DedupeResult:
        """Collapse parallel current relations with the same endpoints and type but different ids into one.

        The survivor of each group is the lowest id, whichever is newer, and only its version history is
        kept: every version of each duplicate is deleted, and the plan lists how many per duplicate in
        versions_lost (the result's note states the rule). Properties are unioned: the survivor wins a
        conflict, then each duplicate in id order, and every key a duplicate loses is reported in the group's
        conflicts. The survivor takes the earliest event_time of the group, the duplicates' evidence moves
        onto it (recounting its distinct sources), decisions that used a duplicate as a step are repointed
        to it, and the duplicates are then deleted. Relations a contradiction invalidated are never grouped. A group
        holding a certified relation is listed in certified and left alone, since merging would change or delete
        what a person verified; uncertify it to merge.

        @param dry_run (bool): list the groups without merging them; True by default.
        @return (DedupeResult): each group's survivor, duplicates, conflicting keys, and versions lost per
            duplicate, the groups left alone as certified, the survivor rule, and delete counts (no deleted block on a
            dry run).
        """
        check_options("maintenance.dedupeRelations", options, ["dry_run"])
        _ops._require_bool("dry_run", dry_run)
        ns = self._c.namespace
        reader = await self._c._reader()
        groups: dict[tuple[str, str, str], list[Relation]] = {}
        for rel in await _m.scan_relations(reader, ns):
            groups.setdefault((rel.from_entity, rel.type, rel.to_entity), []).append(rel)
        plan = []
        held = []
        for (f, t, to), rels in sorted(groups.items()):
            if len(rels) < 2:
                continue
            survivor, *duplicates = sorted(rels, key=lambda r: r.id)
            _, conflicts = _m.fold_properties(survivor, duplicates)
            (held if any(r.certified_at is not None for r in rels) else plan).append(
                DedupeGroup(
                    from_entity=f,
                    type=t,
                    to_entity=to,
                    survivor=survivor.id,
                    duplicates=[r.id for r in duplicates],
                    conflicts=conflicts,
                    versions_lost={
                        r.id: len(await _ops.list_relation_versions(reader, ns, r.id, newest_first=False))
                        for r in duplicates
                    },
                )
            )
        result = DedupeResult(dry_run=dry_run, groups=plan, certified=held, note=_SURVIVOR_RULE if plan else None)
        if dry_run:
            return result
        counts = dict(_ops._NO_DELETES)
        merged = []
        for group in plan:
            ends = (group.from_entity, group.type, group.to_entity)
            done, now_certified, folded = await self._c._write(
                _m.merge_relations, group.survivor, group.duplicates, ends
            )
            _m.add_counts(counts, done)
            if now_certified:
                held.append(group)
            elif folded is not None:
                merged.append(folded)
        result.groups = merged
        result.certified = sorted(held, key=lambda g: (g.from_entity, g.type, g.to_entity))
        result.note = _SURVIVOR_RULE if merged else None
        result.deleted = DeleteResult(**counts)
        _log.info(
            "deduplicated %d relation groups in namespace %r, removing %d duplicates",
            len(merged),
            ns,
            sum(len(g.duplicates) for g in merged),
        )
        return result

    async def duplicate_entities(
        self,
        *,
        type: str | None = None,
        threshold: float = 0.92,
        limit: int = 100,
        max_comparisons: int | None = None,
        **options: Unpack[_NoOptions],
    ) -> list[DuplicateEntityGroup]:
        """List groups of stored entities the default resolver would merge, without changing anything.

        A pair is reported when its types are compatible and DefaultResolver(fuzzy=True, threshold=threshold) would
        merge them: a shared external id, a folded name or alias match, or a similar name that distinct_names keeps
        together. A group is a connected set of pairs with the confidence and reason of its strongest pair. The
        similarity pass compares every pair of entities of the same type, so its time grows with the square of the
        largest type's size; max_comparisons fails the call with scan_too_large before that pass when it would
        compare more pairs.

        @param type (str | None): only entities of this type and the types it may merge with, ignoring letter case.
        @param threshold (float): the name similarity a similarity pair needs, in (0, 1].
        @param limit (int): the most groups to return.
        @param max_comparisons (int | None): the most same-type pairs the similarity pass may compare, at least 1,
            or None for no bound.
        @return (list[DuplicateEntityGroup]): each group's entity ids in id order, reason, and confidence; highest
            confidence first, then by id.
        """
        check_options("maintenance.duplicateEntities", options, ["type", "threshold", "limit", "max_comparisons"])
        _ops._require_optional_text("type filter", type)
        resolver = resolution.DefaultResolver(fuzzy=True, threshold=threshold)
        _ops._require_int("limit", limit)
        if limit < 1:
            raise ValidationError(f"limit must be >= 1, got {limit}", field="limit")
        if max_comparisons is not None:
            _ops._require_int("max_comparisons", max_comparisons)
            if max_comparisons < 1:
                raise ValidationError(f"max_comparisons must be >= 1, got {max_comparisons}", field="max_comparisons")
        return await resolution.duplicate_entities(
            await self._c._reader(),
            self._c.namespace,
            resolver,
            type=None if type is None else _ops._clean_text(type),
            limit=int(limit),
            schema=self._c.schema,
            max_comparisons=None if max_comparisons is None else int(max_comparisons),
        )

    async def rename_type(
        self,
        old: str,
        new: str,
        *,
        kind: Literal["entity", "relation"] = "entity",
        dry_run: bool = True,
        **options: Unpack[_NoOptions],
    ) -> RenameTypeResult:
        """Rename an entity or relation type across stored data, moving what has it to the new type and id.

        Every entity of type old, ignoring letter case and placeholders included, takes type new and the id
        new:<name part>. Its relations move with every version, relation, preference, and decision ids derived from it
        are derived again, and its evidence, profile, decision links, and the merge records it survived follow. With
        kind="relation", every version of every relation of type old takes type new, its id derived again when it was
        derived, with its evidence, decision steps, and retirements. A new id that is already stored is a conflict: a
        dry run lists it, and an apply raises ConflictError before writing. With a schema, a type it does not declare
        gives an unknown_entity_type or unknown_relation_type warning, or fails in strict mode.

        @param old (str): the type to rename.
        @param new (str): the new type; with a schema, an alias becomes its type name.
        @param kind (str): "entity" or "relation".
        @param dry_run (bool): count what would move without moving it; True by default.
        @return (RenameTypeResult): the entities, relations, preferences, and decisions that move, the conflicting
            ids, and schema warnings.
        """
        check_options("maintenance.renameType", options, ["kind", "dry_run"])
        _ops._require_text("old type", old)
        _ops._require_text("new type", new)
        _ops._require_choice("kind", kind, frozenset({"entity", "relation"}))
        _ops._require_bool("dry_run", dry_run)
        schema = self._c.schema
        if kind == "entity":
            new = canonical_entity_type(_ops._clean_text(new), schema)
            _ops._validate_entity_identity(_ids.entity_id(new, new), new, new)
            declared = schema is None or new in {t.name for t in schema.entities}
            rename = _m.rename_entity_type
        else:
            new = normalize_rel_type(canonical_relation_type(_ops._clean_text(new), schema))
            _ops._reject_reserved_rel_type(new, new)
            declared = schema is None or new in _relation_index(schema)
            rename = _m.rename_relation_type
        warnings = []
        if not declared and self._c._schema_mode != "off":
            message = f"{kind} type {new!r} is not in the schema"
            if self._c._schema_mode == "strict":
                raise ValidationError(message, code="schema_violation", field="new")
            warnings.append(InsertWarning(code=f"unknown_{kind}_type", message=message))
        if dry_run:
            result = await rename(await self._c._reader(), self._c.namespace, old, new, False)
        else:
            result = await self._c._write(rename, old, new, True)
            moved = (result.relations, "relations") if kind == "relation" else (result.entities, "entities")
            _log.info("renamed %d %s of type %r to %r in namespace %r", *moved, old, new, self._c.namespace)
        result.warnings = warnings
        return result

    async def migrate_attributes(
        self,
        type: str,
        action: Literal["rename", "drop", "default"],
        *,
        from_key: str | None = None,
        to_key: str | None = None,
        key: str | None = None,
        value: Any = None,
        dry_run: bool = True,
        **options: Unpack[_NoOptions],
    ) -> MigrateAttributesResult:
        """Migrate keys. @param type (str): type. @return (MigrateAttributesResult): plan."""
        check_options("maintenance.migrateAttributes", options, ["from_key", "to_key", "key", "value", "dry_run"])
        _ops._require_text("type", type)
        _ops._require_choice("action", action, frozenset({"default", "drop", "rename"}), attach=True)
        _ops._require_bool("dry_run", dry_run)
        if action == "rename":
            _ops._require_text("from_key", from_key)
            _ops._require_text("to_key", to_key)
            if from_key == to_key or key is not None or value is not None:
                raise ValidationError("rename needs distinct from_key and to_key and no key or value")
            _ops._require_json_mapping("properties", {from_key: None, to_key: None})
        else:
            _ops._require_text("key", key)
            if from_key is not None or to_key is not None or (action == "drop" and value is not None):
                raise ValidationError("drop and default take key, with value only for default")
            value = _ops._require_json_mapping("properties", {key: value})[key]
        canonical = partial(canonical_entity_type, schema=self._c.schema)
        type = _ops.entity_type_key(type, canonical=canonical)
        if self._c.schema is not None and type not in {_ops.entity_type_key(t.name) for t in self._c.schema.entities}:
            raise ValidationError(f"entity type {type!r} is not in the schema", code="schema_violation", field="type")
        args = (type, action, from_key, to_key, key, value, not dry_run)
        if dry_run:
            return await _m.migrate_attributes(await self._c._reader(), self._c.namespace, *args)
        return await self._c._write(_m.migrate_attributes, *args)
