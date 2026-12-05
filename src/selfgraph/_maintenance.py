from __future__ import annotations

import math
from collections import Counter
from collections.abc import Callable, Iterable, Mapping
from datetime import datetime, timedelta, timezone
from functools import partial
from typing import Any, NamedTuple

from . import _ops
from . import ids as _ids
from ._serde import (
    L_ENTITY,
    L_EVIDENCE,
    L_MERGE,
    L_PROFILE,
    L_SOURCE,
    L_TRACE,
    R_CONSIDERED,
    aware,
    decode_entity,
    decode_evidence,
    encode_entity_props,
    from_iso,
    preference_stance_of,
    relevance_props,
    to_iso,
)
from .errors import ConflictError, ValidationError
from .ids import normalize_rel_type, number_text
from .models import (
    DecisionTrace,
    DedupeGroup,
    Entity,
    LintIssue,
    MigrateAttributesResult,
    Preference,
    Relation,
    RenameTypeResult,
)
from .schema import Schema, _relation_index, canonical_entity_type, canonical_relation_type

_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
_MS = timedelta(milliseconds=1)
_DAY_MS = 86_400_000
_SCALE = 1_000_000
_LINT_SAMPLE = 5


def epoch_ms(dt: datetime) -> int:
    """Whole milliseconds since the Unix epoch, floored, so Python and TypeScript see the same instant.

    @param dt (datetime): the datetime.
    @return (int): milliseconds since 1970-01-01T00:00:00Z.
    """
    return (aware(dt) - _EPOCH) // _MS


def latest(timestamps: Iterable[datetime | None]) -> datetime:
    """The most recent of the given timestamps, ignoring missing ones.

    @param timestamps (Iterable[datetime | None]): created_at, updated_at, or event_time values.
    @return (datetime): the latest one, compared as UTC.
    """
    return max((aware(t) for t in timestamps if t is not None), key=epoch_ms)


def relevance_score(timestamps: Iterable[datetime | None], now: datetime, half_life_days: float, signal: int) -> float:
    """Score how relevant a memory is from its recency and how often it was seen.

    recency = 0.5 ** (age_days / half_life_days), where age_days counts whole milliseconds from the latest
    timestamp to now and is never negative; frequency = signal / (signal + 1); the score is
    recency * (1 + frequency) / 2, rounded half up to six decimals, so it lies in [0, 1).

    @param timestamps (Iterable[datetime | None]): the item's timestamps; the latest one dates it.
    @param now (datetime): the reference time.
    @param half_life_days (float): the days after which recency halves.
    @param signal (int): source_count, plus degree for an entity.
    @return (float): the relevance score.
    """
    age_ms = max(0, epoch_ms(now) - epoch_ms(latest(timestamps)))
    recency = 0.5 ** (age_ms / _DAY_MS / half_life_days)
    frequency = signal / (signal + 1)
    return min(math.floor(recency * (1 + frequency) / 2 * _SCALE + 0.5) / _SCALE, 0.999999)


def require_number(field: str, value: Any, *, positive: bool = False, upper: float | None = None) -> None:
    """Validate a value is a finite real number, optionally strictly positive or within [0, upper].

    @param field (str): the field name for the error message.
    @param value (Any): the value to check.
    @param positive (bool): also require the value to be greater than zero.
    @param upper (float | None): also require the value to be between 0 and this, inclusive.
    @return (None): nothing; raises ValidationError otherwise.
    """
    if isinstance(value, bool) or not isinstance(value, int | float) or not math.isfinite(value):
        raise ValidationError(f"{field} must be a finite number, got {value!r}")
    if positive and value <= 0:
        raise ValidationError(f"{field} must be greater than 0, got {number_text(value)}")
    if upper is not None and not 0 <= value <= upper:
        raise ValidationError(f"{field} must be between 0 and {upper}, got {number_text(value)}")


async def scan_entities(runner: Any, ns: str) -> list[Entity]:
    """Read every entity in the namespace, a page at a time.

    @param runner (Any): graph runner.
    @param ns (str): namespace.
    @return (list[Entity]): the entities in id order.
    """
    return await _ops._paged(partial(_ops.list_entities, runner, ns, type=None, name=None))


async def scan_live_merges(runner: Any, ns: str) -> list[dict]:
    """Read every merge record in the namespace that has not been reverted, a page at a time.

    @param runner (Any): graph runner.
    @param ns (str): namespace.
    @return (list[dict]): the stored merge records, in id order.
    """
    rows = await _ops._paged(partial(runner.match_nodes, ns, L_MERGE, order_by="id"))
    return [row for row in rows if row.get("reverted_at") is None]


async def scan_relations(runner: Any, ns: str) -> list[Relation]:
    """Read the current version of every relation in the namespace, a page at a time.

    @param runner (Any): graph runner.
    @param ns (str): namespace.
    @return (list[Relation]): the current relations in id order.
    """
    return await _ops._paged(partial(_ops.list_relations, runner, ns, from_entity=None, type=None, to_entity=None))


async def write_entity_relevance(runner: Any, ns: str, scores: dict[str, float], at: datetime) -> int:
    """Store relevance on entities in place, rereading each under its lock so a concurrent edit is kept.

    @param runner (Any): graph runner.
    @param ns (str): namespace.
    @param scores (dict[str, float]): the relevance per entity id.
    @param at (datetime): when the scores were computed.
    @return (int): how many entities were written; deleted ones are skipped.
    """
    for eid in scores:
        await runner.lock_node(ns, L_ENTITY, eid)
    by_type: dict[str, list[tuple[str, dict]]] = {}
    for eid, props in (await _ops._nodes_by_id(runner, ns, L_ENTITY, list(scores))).items():
        e = decode_entity(props)
        fields = e.model_dump(exclude={"relevance", "relevance_at", "warnings"})
        encoded = encode_entity_props(ns=ns, **fields, relevance=scores[eid], relevance_at=at)
        by_type.setdefault(e.type, []).append((eid, encoded))
    await _ops._precheck_nodes(runner, ns, L_ENTITY, [row for rows in by_type.values() for row in rows])
    for etype, rows in by_type.items():
        await runner.upsert_nodes(ns, L_ENTITY, rows, extra_label=etype)
    return sum(len(rows) for rows in by_type.values())


async def write_relation_relevance(
    runner: Any, ns: str, relations: list[Relation], scores: dict[str, float], at: datetime
) -> int:
    """Store relevance on the current version of relations in place, without a new version, in batched writes.

    Each current version is read again in a batch and rewritten with its revision, so a relation retired or deleted
    since the scan is skipped.

    @param runner (Any): graph runner.
    @param ns (str): namespace.
    @param relations (list[Relation]): the scanned relations to score.
    @param scores (dict[str, float]): the relevance per relation id.
    @param at (datetime): when the scores were computed.
    @return (int): how many relations were written.
    """
    found = await _ops._current_relations(runner, ns, [(rel.id, rel) for rel in relations])
    rows = [
        (edge["type"], edge["from_id"], edge["to_id"], {**edge["props"], **relevance_props(scores[rid], at)})
        for rid, edge in found.items()
        if edge["props"]["is_current"]
    ]
    await _ops._precheck_edges(runner, ns, L_ENTITY, L_ENTITY, rows)
    if rows:
        await runner.create_edges(ns, L_ENTITY, L_ENTITY, rows)
    return len(rows)


class PruneBatch(NamedTuple):
    counts: dict[str, int]
    entity_ids: list[str]
    relation_ids: list[str]
    certified: list[str]
    merge_ids: list[str]


async def _current_touching(runner: Any, ns: str, eids: list[str]) -> dict[str, Relation]:
    """Read the current relations that start or end at some entities.

    @param runner (Any): graph runner.
    @param ns (str): namespace.
    @param eids (list[str]): the entity ids.
    @return (dict[str, Relation]): the current relations by id.
    """
    found: dict[str, Relation] = {}
    for side in ("from_in", "to_in"):
        for edge in await _ops._edges_into(runner, ns, L_ENTITY, L_ENTITY, side, eids, current_only=True):
            if _ops._is_relation_type(edge["type"]):
                found[edge["props"]["id"]] = _ops._relation_of(edge)
    return found


async def prune_entities(
    runner: Any,
    ns: str,
    eids: list[str],
    still_matches: Callable[[Entity], bool],
    include_certified: bool,
    caps: Mapping[str, _ops.RelationCap],
) -> PruneBatch:
    """Delete the entities a prune planned, after checking the plan again under their locks.

    Each entity is read again with the current relations that touch it, and those relations' source entities are
    locked too, so a concurrent certify or edit either lands before the check or waits for the delete. An entity
    that no longer matches, or that a certified relation now connects (unless include_certified), is kept. The
    relations listed are the current ones the deleted entities took with them, including any created since the scan,
    and the merges listed are the live merge records they took with them, including any made since the scan.

    @param runner (Any): graph runner.
    @param ns (str): namespace.
    @param eids (list[str]): the planned entity ids.
    @param still_matches (Callable[[Entity], bool]): the prune criteria, applied to the entity as stored now.
    @param include_certified (bool): also delete entities a certified relation connects.
    @param caps (Mapping[str, RelationCap]): the schema's max_count limits, to settle endpoints after deletes.
    @return (PruneBatch): the delete counts, the entities, relations, and live merge records deleted, and the
        certified relations kept.
    """
    for eid in eids:
        await runner.lock_node(ns, L_ENTITY, eid)
    touching = await _current_touching(runner, ns, eids)
    for source in sorted({r.from_entity for r in touching.values()} - set(eids)):
        await runner.lock_node(ns, L_ENTITY, source)
    stored = await _ops._nodes_by_id(runner, ns, L_ENTITY, list(eids))
    live = [eid for eid, props in stored.items() if still_matches(decode_entity(props))]
    touching = await _current_touching(runner, ns, live)
    certified = [] if include_certified else [r for r in touching.values() if r.certified_at is not None]
    held = {eid for r in certified for eid in (r.from_entity, r.to_entity)}
    doomed = sorted(eid for eid in live if eid not in held)
    gone = set(doomed)
    taken = sorted(rid for rid, r in touching.items() if r.from_entity in gone or r.to_entity in gone)
    merges = {
        row["id"]
        for side in ("survivor_id", "absorbed_id")
        for row in await _ops._nodes_where(runner, ns, L_MERGE, side, doomed)
        if row.get("reverted_at") is None
    }
    counts = await _ops.delete_entities(runner, ns, doomed, caps)
    return PruneBatch(counts, doomed, taken, sorted(r.id for r in certified), sorted(merges))


async def prune_relations(
    runner: Any,
    ns: str,
    rids: list[str],
    still_matches: Callable[[Relation], bool],
    include_certified: bool,
    caps: Mapping[str, _ops.RelationCap],
) -> PruneBatch:
    """Delete the relations a prune planned, after reading each again under its source entity's lock.

    A relation that is gone, no longer current, no longer matches, or is now certified (unless include_certified)
    is kept.

    @param runner (Any): graph runner.
    @param ns (str): namespace.
    @param rids (list[str]): the planned relation ids.
    @param still_matches (Callable[[Relation], bool]): the prune criteria, applied to the relation as stored now.
    @param include_certified (bool): also delete certified relations.
    @param caps (Mapping[str, RelationCap]): the schema's max_count limits, to settle endpoints after deletes.
    @return (PruneBatch): the delete counts, the relations deleted, and the certified relations kept.
    """
    doomed: list[str] = []
    certified: list[str] = []
    for rid in rids:
        rel = await _ops.get_relation_current(runner, ns, rid)
        if rel is None:
            continue
        await runner.lock_node(ns, L_ENTITY, rel.from_entity)
        rel = await _ops.get_relation_current(runner, ns, rid)
        if rel is None or not still_matches(rel):
            continue
        if rel.certified_at is not None and not include_certified:
            certified.append(rid)
            continue
        doomed.append(rid)
    counts = await _ops.delete_relations(runner, ns, doomed, caps)
    return PruneBatch(counts, [], doomed, certified, [])


def add_counts(total: dict[str, int], counts: dict[str, int]) -> None:
    """Add one delete's counts into a running total.

    @param total (dict[str, int]): the running DeleteResult counts.
    @param counts (dict[str, int]): one delete's counts.
    @return (None): nothing; total is updated in place.
    """
    for key, value in counts.items():
        total[key] = total.get(key, 0) + value


def fold_properties(survivor: Relation, duplicates: list[Relation]) -> tuple[dict[str, Any], dict[str, list[str]]]:
    """Union the properties of parallel relations, the survivor winning a conflict, then each duplicate in order.

    @param survivor (Relation): the relation that is kept.
    @param duplicates (list[Relation]): the relations folded into it, in id order.
    @return (tuple[dict[str, Any], dict[str, list[str]]]): the merged properties, and per duplicate id the sorted
        keys whose value lost to an earlier one (duplicates without a conflict are left out).
    """
    merged = dict(survivor.properties)
    conflicts: dict[str, list[str]] = {}
    for rel in duplicates:
        for key, value in rel.properties.items():
            if key not in merged:
                merged[key] = value
            elif not _ops._json_equal(merged[key], value):
                conflicts.setdefault(rel.id, []).append(key)
    return merged, {rid: sorted(keys) for rid, keys in conflicts.items()}


async def merge_relations(
    runner: Any, ns: str, survivor: str, duplicates: list[str], ends: tuple[str, str, str]
) -> tuple[dict[str, int], bool, DedupeGroup | None]:
    """Fold duplicate parallel relations into a survivor: merge properties, event time, and evidence, then delete.

    Properties are unioned with the survivor winning a conflict, then each duplicate in id order (see
    fold_properties). The survivor takes the earliest event_time of the group. Evidence is rewritten onto the
    survivor, which recounts its distinct sources. Every decision step that used any duplicate moves to the
    survivor before a duplicate is deleted, and deleting a duplicate never deletes a decision, so none is lost.
    The group is read again under its source entity's lock, and left alone when any of it is now certified. Only
    relations that still have the planned endpoints and type are folded, and none when the survivor lost them.

    @param runner (Any): graph runner.
    @param ns (str): namespace.
    @param survivor (str): the relation id that is kept.
    @param duplicates (list[str]): the relation ids folded into it.
    @param ends (tuple[str, str, str]): the planned (from_entity, type, to_entity), checked again.
    @return (tuple[dict[str, int], bool, DedupeGroup | None]): the DeleteResult counts of the removed duplicates,
        whether the group was left alone because a relation in it is certified, and the group as merged (the
        duplicates folded, the keys each lost, and the versions deleted per duplicate), or None when none was.
    """
    counts = dict(_ops._NO_DELETES)

    def planned(rel: Relation | None) -> bool:
        return rel is not None and (rel.from_entity, rel.type, rel.to_entity) == ends

    current = await _ops.get_relation_current(runner, ns, survivor)
    if current is None:
        return counts, False, None
    await runner.lock_node(ns, L_ENTITY, current.from_entity)
    current = await _ops.get_relation_current(runner, ns, survivor)
    if not planned(current):
        return counts, False, None
    found = [rel for rid in duplicates if planned(rel := await _ops.get_relation_current(runner, ns, rid))]
    if any(rel.certified_at is not None for rel in (current, *found)):
        return counts, True, None
    if not found:
        return counts, False, None
    evidence = []
    for rel in found:
        rows = await _ops._paged(partial(runner.match_nodes, ns, L_EVIDENCE, equals={"target_id": rel.id}))
        evidence.extend(decode_evidence(row) for row in rows)
    merged, conflicts = fold_properties(current, found)
    first = min((aware(r.event_time) for r in (current, *found) if r.event_time is not None), default=None)
    same_time = to_iso(first) == to_iso(current.event_time)
    await _ops.update_relation(
        runner,
        ns,
        survivor,
        set_properties={k: v for k, v in merged.items() if k not in current.properties},
        remove_properties=[],
        event_time=None if same_time else first,
        evidence=evidence,
    )
    gone = [
        {"props": {"id": rel.id}, "type": rel.type, "from_id": rel.from_entity, "to_id": rel.to_entity} for rel in found
    ]
    found = [rel.id for rel in found]
    tids = await _ops._traces_touching_relations(runner, ns, found)
    await _ops._repoint_steps(runner, ns, tids, dict.fromkeys(found, survivor))
    versions_lost: dict[str, int] = {}
    for rid in found:
        versions_lost[rid] = await runner.delete_edges(ns, rid)
        counts["deleted_relation_versions"] += versions_lost[rid]
        await _ops._delete_evidence(runner, ns, rid)
    await _ops.repoint_retired(runner, ns, gone, dict.fromkeys(found, survivor))
    group = DedupeGroup(
        from_entity=ends[0],
        type=ends[1],
        to_entity=ends[2],
        survivor=survivor,
        duplicates=found,
        conflicts=conflicts,
        versions_lost=versions_lost,
    )
    return counts, False, group


async def _move_evidence(runner: Any, ns: str, moved: Mapping[str, str]) -> None:
    """Move the evidence of entities or relations that changed id onto their new ids, rederiving each evidence id.

    @param runner (Any): graph runner.
    @param ns (str): namespace.
    @param moved (Mapping[str, str]): each old target id to its new id.
    @return (None): nothing.
    """
    rows = await _ops._nodes_where(runner, ns, L_EVIDENCE, "target_id", [k for k, v in moved.items() if k != v])
    fresh = []
    for row in rows:
        ev, target = decode_evidence(row), moved[row["target_id"]]
        evid = _ids.evidence_id(
            target, ev.source_id, ev.source_version, ev.chunk_id, ev.quote, ev.start_offset, ev.end_offset
        )
        fresh.append((evid, {**row, "id": evid, "target_id": target}))
    await runner.upsert_nodes(ns, L_EVIDENCE, fresh)
    await runner.delete_nodes(ns, L_EVIDENCE, [row["id"] for row in rows])


def _relation_ids(edges: list[dict], ends: Mapping[str, str], rtype: str | None) -> dict[str, str]:
    """The id each relation takes when its endpoints or type change: derived again when it was derived, else kept.

    @param edges (list[dict]): the relation versions that move.
    @param ends (Mapping[str, str]): each entity id that changes to its new id.
    @param rtype (str | None): the new relation type, or None to keep each one's type.
    @return (dict[str, str]): each relation id to its new id.
    """
    moved = {}
    for e in edges:
        rid, f, t = e["props"]["id"], e["from_id"], e["to_id"]
        derived = rid == _ids.relation_id(f, e["type"], t)
        moved[rid] = _ids.relation_id(ends.get(f, f), rtype or e["type"], ends.get(t, t)) if derived else rid
    return moved


async def move_relations(
    runner: Any, ns: str, edges: list[dict], ends: Mapping[str, str], rtype: str | None = None
) -> dict[str, str]:
    """Rewrite every version of some relations onto new endpoints or a new type, keeping their history and evidence.

    @param runner (Any): graph runner.
    @param ns (str): namespace.
    @param edges (list[dict]): every version of the relations that move.
    @param ends (Mapping[str, str]): each entity id that changes to its new id.
    @param rtype (str | None): the new relation type, or None to keep each one's type.
    @return (dict[str, str]): each moved relation id to its new id.
    """
    moved = _relation_ids(edges, ends, rtype)
    rows = []
    for e in edges:
        by = e["props"].get("invalidated_by")
        props = {**e["props"], "id": moved[e["props"]["id"]], "invalidated_by": moved.get(by, by)}
        rows.append((rtype or e["type"], ends.get(e["from_id"], e["from_id"]), ends.get(e["to_id"], e["to_id"]), props))
    await _ops._precheck_edges(runner, ns, L_ENTITY, L_ENTITY, rows)
    for rid in moved:
        await runner.delete_edges(ns, rid)
    await runner.create_edges(ns, L_ENTITY, L_ENTITY, rows)
    await _ops.repoint_retired(runner, ns, edges, moved)
    await _move_evidence(runner, ns, moved)
    return moved


async def rename_entity_type(runner: Any, ns: str, old: str, new: str, apply: bool) -> RenameTypeResult:
    """Give every entity of one type a new type and id, and move everything that references it to the new id.

    An entity keeps the name part of its id under the new type's prefix. Its relations keep every version, and a
    relation, preference, or decision id derived from it is derived again. Evidence, profiles, decision steps, and the
    survivor of merge records follow. Nothing is written when a new id is already stored.

    @param runner (Any): graph runner.
    @param ns (str): namespace.
    @param old (str): the type to rename, ignoring letter case.
    @param new (str): the new type, already validated.
    @param apply (bool): write the rename; False only plans it.
    @return (RenameTypeResult): what moves, and the new ids already stored; raises ConflictError on apply when any is.
    """
    key = _ops.entity_type_key(old)
    entities = [e for e in await scan_entities(runner, ns) if _ops.entity_type_key(e.type) == key]
    await _ops._lock_nodes(runner, ns, L_ENTITY, [e.id for e in entities] if apply else [])
    renamed = {e.id: f"{_ids.slug(new)}:{e.id.split(':', 1)[1]}" for e in entities}
    for nid in renamed.values():
        _ops._require_id_size("entity", nid)
    moved = {eid: nid for eid, nid in renamed.items() if eid != nid}
    eids = list(moved)

    def swap(eid: Any) -> Any:
        return moved.get(eid, eid)

    edges = [
        e
        for side in ("from_in", "to_in")
        for e in await _ops._edges_into(runner, ns, L_ENTITY, L_ENTITY, side, eids)
        if _ops._is_relation_type(e["type"])
    ]
    edges = list({(e["props"]["id"], _ops._revision(e)): e for e in edges}.values())
    profiles = [_ids.profile_id(eid) for eid in eids]
    every = await _ops._paged(
        partial(runner.match_edges, ns, from_label=L_PROFILE, to_label=L_ENTITY), page=_ops._BATCH
    )
    prefs = [e for e in every if {e["from_id"], e["to_id"], e["props"].get("about_entity")} & {*profiles, *eids}]
    rids = _relation_ids(edges, moved, None)
    tids = {
        *await _ops._traces_touching_entities(runner, ns, eids),
        *await _ops._traces_touching_relations(runner, ns, [r for r, n in rids.items() if r != n]),
        *(
            e["from_id"]
            for e in await _ops._edges_into(runner, ns, L_TRACE, L_ENTITY, "to_in", eids, type=R_CONSIDERED)
        ),
    }
    result = RenameTypeResult(
        dry_run=not apply,
        old=_ops._clean_text(old),
        new=new,
        entities=len(entities),
        relations=len(rids),
        preferences=len({e["props"]["id"] for e in prefs}),
        decisions=len(tids),
        conflicts=sorted(await _ops._nodes_by_id(runner, ns, L_ENTITY, list(moved.values()))),
    )
    if not apply:
        return result
    if result.conflicts:
        raise ConflictError("Entity", result.conflicts[0])
    for e in entities:
        if e.id not in moved:
            await runner.remove_node_label(ns, L_ENTITY, e.id, e.type)
    rows = [
        (
            swap(e.id),
            encode_entity_props(ns=ns, **{**e.model_dump(exclude={"warnings"}), "id": swap(e.id), "type": new}),
        )
        for e in entities
    ]
    await _ops._precheck_nodes(runner, ns, L_ENTITY, rows)
    await runner.upsert_nodes(ns, L_ENTITY, rows, extra_label=new)
    rids = await move_relations(runner, ns, edges, moved)
    await _move_evidence(runner, ns, moved)
    for row in (await _ops._nodes_by_id(runner, ns, L_PROFILE, profiles)).values():
        await _ops._ensure_profile(runner, ns, swap(row["subject_entity"]), from_iso(row["created_at"]))
    pids, rows = {}, []
    for e in prefs:
        p, stance, subject, value = (
            e["props"],
            preference_stance_of(e["type"]),
            swap(e["props"]["subject_entity"]),
            swap(e["to_id"]),
        )
        derived = p["id"] == _ids.preference_id(p["subject_entity"], stance, p["key"], e["to_id"])
        pids[p["id"]] = _ids.preference_id(subject, stance, p["key"], value) if derived else p["id"]
        props = {**p, "id": pids[p["id"]], "subject_entity": subject, "about_entity": swap(p.get("about_entity"))}
        rows.append((e["type"], _ids.profile_id(subject), value, props))
    for pid in pids:
        await runner.delete_edges(ns, pid)
    await runner.create_edges(ns, L_PROFILE, L_ENTITY, rows)
    for d in await _ops.get_traces(runner, ns, sorted(tids)):
        derived = d.id == _ids.decision_id(d.actor_entity, d.title)
        await _ops._delete_trace_quietly(runner, ns, d.id)
        await _ops.upsert_trace(
            runner,
            ns,
            tid=_ids.decision_id(swap(d.actor_entity), d.title) if derived else d.id,
            step_rel_ids=[rids.get(s.relation_id, s.relation_id) for s in d.steps],
            actor_entity=swap(d.actor_entity),
            outcome_entity=swap(d.outcome_entity),
            alternative_entities=[swap(a) for a in d.alternative_entities],
            created_at=d.created_at,
            updated_at=d.updated_at,
            **d.model_dump(include={"title", "summary", "rationale", "status", "event_time"}),
        )
    merges = await _ops._nodes_where(runner, ns, L_MERGE, "survivor_id", eids)
    await runner.upsert_nodes(ns, L_MERGE, [(m["id"], {**m, "survivor_id": swap(m["survivor_id"])}) for m in merges])
    await runner.delete_nodes(ns, L_PROFILE, profiles)
    await runner.delete_nodes(ns, L_ENTITY, eids)
    return result


async def rename_relation_type(runner: Any, ns: str, old: str, new: str, apply: bool) -> RenameTypeResult:
    """Give every relation of one type, with every version, a new type, deriving its id again when it was derived.

    Evidence, decision steps, and the relations each one retired follow the new ids. Nothing is written when a new id
    is already stored.

    @param runner (Any): graph runner.
    @param ns (str): namespace.
    @param old (str): the relation type to rename, in any spelling normalize_rel_type accepts.
    @param new (str): the new relation type, already normalized and validated.
    @param apply (bool): write the rename; False only plans it.
    @return (RenameTypeResult): what moves, and the new ids already stored; raises ConflictError on apply when any is.
    """
    rtype = normalize_rel_type(old)
    fetch = partial(runner.match_edges, ns, from_label=L_ENTITY, to_label=L_ENTITY, type=rtype)
    edges = await _ops._paged(fetch, page=_ops._BATCH)
    await _ops._lock_nodes(runner, ns, L_ENTITY, sorted({e["from_id"] for e in edges}) if apply else [])
    rids = _relation_ids(edges, {}, new)
    changed = [rid for rid, nid in rids.items() if rid != nid]
    tids = await _ops._traces_touching_relations(runner, ns, changed)
    conflicts = sorted({rids[rid] for rid in changed if await _ops.relation_exists(runner, ns, rids[rid])})
    result = RenameTypeResult(
        dry_run=not apply, old=rtype, new=new, relations=len(rids), decisions=len(tids), conflicts=conflicts
    )
    if not apply:
        return result
    if conflicts:
        raise ConflictError("Relation", conflicts[0])
    await _ops._repoint_steps(runner, ns, tids, await move_relations(runner, ns, edges, {}, new))
    return result


def lint(
    entities: list[Entity],
    relations: list[Relation],
    preferences: list[Preference],
    decisions: list[DecisionTrace],
    supported: set[str],
    schema: Schema | None,
    merged: Iterable[str] = (),
) -> list[LintIssue]:
    """Find what makes a graph a weak source of answers, without changing it.

    orphan_entity: an entity no current relation, preference, decision, or live merge record references; a merge
    survivor is kept off it, since deleting it would delete the merge and lose its unmerge. unsupported_fact: a current
    relation with no evidence record. stale_decision_step: a decision with a step whose relation is no longer
    current. type_off_schema: with a schema, an entity other than a placeholder, or a relation, whose type it does not
    declare. unresolved_placeholder: a placeholder entity that no insert has filled in yet.

    @param entities (list[Entity]): every entity.
    @param relations (list[Relation]): every current relation.
    @param preferences (list[Preference]): every current preference.
    @param decisions (list[DecisionTrace]): every decision.
    @param supported (set[str]): the ids that have at least one evidence record.
    @param schema (Schema | None): the schema, or None to skip the type check.
    @param merged (Iterable[str]): the entity ids a live merge record references.
    @return (list[LintIssue]): each problem found, with its count and the first ids in id order.
    """
    used = {*merged, *(eid for r in relations for eid in (r.from_entity, r.to_entity))}
    used.update(eid for p in preferences for eid in (p.subject_entity, p.value_entity, p.about_entity) if eid)
    for d in decisions:
        used.update(eid for eid in (d.actor_entity, d.outcome_entity, *d.alternative_entities) if eid)
        used.update(eid for step in d.steps for eid in (step.from_entity, step.to_entity))
    current = {r.id for r in relations}
    found = {
        "orphan_entity": [e.id for e in entities if e.id not in used],
        "unsupported_fact": [r.id for r in relations if r.id not in supported],
        "stale_decision_step": [d.id for d in decisions if any(s.relation_id not in current for s in d.steps)],
        "type_off_schema": [],
    }
    if schema is not None:
        names = {t.name for t in schema.entities}
        declared = _relation_index(schema)
        found["type_off_schema"] = [
            *(e.id for e in entities if not e.placeholder and canonical_entity_type(e.type, schema) not in names),
            *(r.id for r in relations if normalize_rel_type(canonical_relation_type(r.type, schema)) not in declared),
        ]
    found["unresolved_placeholder"] = [e.id for e in entities if e.placeholder]
    return [
        LintIssue(code=code, count=len(ids), sample=sorted(ids)[:_LINT_SAMPLE]) for code, ids in found.items() if ids
    ]


def _by_type(items: Iterable[Entity | Relation]) -> dict[str, int]:
    """Count items by type, keys sorted.

    @param items (Iterable[Entity | Relation]): the entities or relations.
    @return (dict[str, int]): each type with its count, in type order.
    """
    return dict(sorted(Counter(item.type for item in items).items()))


async def inspect(runner: Any, ns: str, schema: Schema | None) -> tuple[dict[str, Any], list[LintIssue]]:
    """Count what a namespace holds and lint it, reading every item a page at a time.

    @param runner (Any): graph runner.
    @param ns (str): namespace.
    @param schema (Schema | None): the schema to check types against, or None.
    @return (tuple[dict[str, Any], list[LintIssue]]): the counts of entities, current relations, current
        preferences, decisions, and sources, entities and current relations by type, and the lint issues.
    """
    entities = await scan_entities(runner, ns)
    relations = await scan_relations(runner, ns)
    preferences = await _ops._paged(
        partial(_ops.list_preferences, runner, ns, subject_entity=None, key=None, stance=None)
    )
    decisions = await _ops._paged(partial(_ops.list_traces, runner, ns, actor_entity=None, status=None))
    sources = await _ops._paged(partial(runner.match_nodes, ns, L_SOURCE, order_by="id"))
    evidence = await _ops._paged(partial(runner.match_nodes, ns, L_EVIDENCE, order_by="id"))
    counts = {
        "entities": len(entities),
        "relations": len(relations),
        "preferences": len(preferences),
        "decisions": len(decisions),
        "sources": len(sources),
        "entity_types": _by_type(entities),
        "relation_types": _by_type(relations),
    }
    supported = {row["target_id"] for row in evidence}
    merged = {m[side] for m in await scan_live_merges(runner, ns) for side in ("survivor_id", "absorbed_id")}
    return counts, lint(entities, relations, preferences, decisions, supported, schema, merged)


async def migrate_attributes(
    runner: Any,
    ns: str,
    type: str,
    action: str,
    from_key: str | None,
    to_key: str | None,
    key: str | None,
    value: Any,
    apply: bool,
) -> MigrateAttributesResult:
    """Migrate keys. @param type (str): type. @return (MigrateAttributesResult): plan, raising on a clash."""
    result = MigrateAttributesResult(dry_run=not apply)
    planned = []
    for entity in await scan_entities(runner, ns):
        if _ops.entity_type_key(entity.type) != type:
            continue
        if apply:
            await runner.lock_node(ns, L_ENTITY, entity.id)
            entity = await _ops.get_entity(runner, ns, entity.id)
            if entity is None or _ops.entity_type_key(entity.type) != type:
                continue
        props = entity.properties
        updates = {}
        removes = []
        if action == "rename":
            if from_key not in props:
                continue
            if to_key in props:
                result.conflicts.append(entity.id)
                continue
            updates[to_key] = props[from_key]
            removes.append(from_key)
        elif action == "drop":
            if key not in props:
                continue
            removes.append(key)
        else:
            if key in props:
                continue
            updates[key] = value
        result.entities += 1
        if apply:
            fields = entity.model_dump(exclude={"warnings"})
            fields["properties"] = {k: v for k, v in props.items() if k not in removes} | updates
            fields["updated_at"] = _ops.now()
            encoded = encode_entity_props(ns=ns, **fields)
            planned.append((entity.id, updates, removes, encoded, entity.type))
    result.conflicts.sort()
    if not apply:
        return result
    if result.conflicts:
        raise ConflictError("Entity", result.conflicts[0])
    await _ops._precheck_nodes(runner, ns, L_ENTITY, [(eid, encoded) for eid, _, _, encoded, _ in planned])
    for eid, updates, removes, encoded, etype in planned:
        await _ops.preserve_entity_writes(runner, ns, [(eid, {"properties": updates, "remove_properties": removes})])
        await runner.upsert_node(ns, L_ENTITY, eid, encoded, extra_label=etype)
    return result
