from __future__ import annotations

from functools import partial
from typing import Any

from . import _ops
from ._serde import L_EDGE_KEY, L_ENTITY, L_SCHEMA, L_WRITE_GENERATION, LABELS
from .errors import ValidationError
from .ids import type_name

SNAPSHOT_VERSION = 1
_SNAPSHOT_LABELS = tuple(label for label in LABELS if label not in (L_EDGE_KEY, L_WRITE_GENERATION))


def _local(props: dict) -> dict:
    """Drop the namespace from stored properties, so a snapshot restores into any namespace.

    @param props (dict): the stored properties.
    @return (dict): the properties without ns.
    """
    return {key: value for key, value in props.items() if key != "ns"}


async def snapshot_rows(reader: Any, ns: str) -> list[dict[str, Any]]:
    """Read every stored node and edge of a namespace, versions and timestamps included, as snapshot rows.

    @param reader (Any): graph runner.
    @param ns (str): namespace.
    @return (list[dict[str, Any]]): the header row, nodes by label and id, edges by label pair, then the end row.
    """
    rows: list[dict[str, Any]] = [{"kind": "snapshot", "version": SNAPSHOT_VERSION, "namespace": ns}]
    held = []
    for label in _SNAPSHOT_LABELS:
        nodes = await _ops._paged(partial(reader.match_nodes, ns, label))
        held += [label] if nodes else []
        rows += ({"kind": "node", "label": label, "props": _local(props)} for props in nodes)
    for from_label in held:
        for to_label in held:
            edges = await _ops._paged(partial(reader.match_edges, ns, from_label=from_label, to_label=to_label))
            rows += (
                {
                    "kind": "edge",
                    "type": edge["type"],
                    "from_label": from_label,
                    "from_id": edge["from_id"],
                    "to_label": to_label,
                    "to_id": edge["to_id"],
                    "props": _local(edge["props"]),
                }
                for edge in edges
            )
    kinds = [row["kind"] for row in rows]
    return [*rows, {"kind": "end", "nodes": kinds.count("node"), "edges": kinds.count("edge")}]


def _valid_row(row: Any) -> bool:
    """Whether a snapshot row is a well-formed node or edge row.

    @param row (Any): the row.
    @return (bool): True for a node or edge row.
    """
    if not isinstance(row, dict) or not isinstance(row.get("props"), dict):
        return False
    if row.get("kind") == "node":
        return row.get("label") in _SNAPSHOT_LABELS and isinstance(row["props"].get("id"), str)
    return (
        row.get("kind") == "edge"
        and isinstance(row.get("type"), str)
        and bool(row["type"])
        and row.get("from_label") in _SNAPSHOT_LABELS
        and row.get("to_label") in _SNAPSHOT_LABELS
        and isinstance(row.get("from_id"), str)
        and isinstance(row.get("to_id"), str)
    )


def _check_end(rows: list | tuple) -> None:
    """Check that the snapshot closes with an end row whose counts match its node and edge rows.

    @param rows (list | tuple): the rows, header first.
    @return (None): raises ValidationError for a missing end row or a count that differs.
    """
    end = rows[-1] if len(rows) > 1 and isinstance(rows[-1], dict) else {}
    counts = [end.get(key) for key in ("nodes", "edges")]
    if end.get("kind") != "end" or not all(type(n) is int for n in counts):
        raise ValidationError(
            "snapshot has no end row with kind 'end' and its node and edge counts, so it may be cut off; "
            "nothing was written",
            field="snapshot",
        )
    kinds = [row.get("kind") if isinstance(row, dict) else None for row in rows[1:-1]]
    held = [kinds.count("node"), kinds.count("edge")]
    if counts != held:
        raise ValidationError(
            f"snapshot end row counts {counts[0]} nodes and {counts[1]} edges, but the snapshot holds "
            f"{held[0]} nodes and {held[1]} edges, so it may be cut off; nothing was written",
            field="snapshot",
        )


def check_snapshot(rows: Any) -> list[dict[str, Any]]:
    """Validate snapshot rows: a version 1 header, node rows, edge rows between those nodes, and a matching end row.

    @param rows (Any): the rows, as export_snapshot returns them.
    @return (list[dict[str, Any]]): the node and edge rows.
    """
    if not isinstance(rows, list | tuple):
        raise ValidationError(f"snapshot must be a list of rows, got {type_name(rows)}", field="snapshot")
    head = rows[0] if rows and isinstance(rows[0], dict) else {}
    version = head.get("version")
    if head.get("kind") != "snapshot" or isinstance(version, bool) or version != SNAPSHOT_VERSION:
        raise ValidationError(
            f"snapshot row 0 must be a header with kind 'snapshot' and version {SNAPSHOT_VERSION}", field="snapshot"
        )
    _check_end(rows)
    for i, row in enumerate(rows[1:-1], 1):
        if not _valid_row(row):
            raise ValidationError(f"snapshot row {i} is not a valid node or edge row", field="snapshot")
    held = {(row["label"], row["props"]["id"]) for row in rows[1:-1] if row["kind"] == "node"}
    for i, row in enumerate(rows[1:-1], 1):
        for end in ("from", "to") if row["kind"] == "edge" else ():
            label, node_id = row[f"{end}_label"], row[f"{end}_id"]
            if (label, node_id) not in held:
                raise ValidationError(
                    f"snapshot row {i} is an edge whose {end} node {label} {node_id!r} "
                    "is not a node row in the snapshot",
                    field="snapshot",
                )
    return list(rows[1:-1])


async def holds_rows(runner: Any, ns: str) -> bool:
    """Whether a namespace holds any stored row other than its schema, deletion records included.

    @param runner (Any): graph runner.
    @param ns (str): namespace.
    @return (bool): True when a snapshot could not restore into it.
    """
    for label in _SNAPSHOT_LABELS:
        if label != L_SCHEMA and await runner.match_nodes(ns, label, limit=1):
            return True
    return False


async def restore_rows(runner: Any, ns: str, rows: list[dict[str, Any]]) -> dict[str, int]:
    """Write checked snapshot rows into an empty namespace as stored, keeping a schema the namespace already stores.

    @param runner (Any): graph runner, inside a transaction.
    @param ns (str): the namespace to restore into.
    @param rows (list[dict[str, Any]]): node and edge rows from check_snapshot.
    @return (dict[str, int]): the nodes and edges written.
    """
    if await holds_rows(runner, ns):
        raise ValidationError(
            f"cannot import a snapshot into namespace {ns!r}: it already holds data; import into an empty namespace",
            field="namespace",
        )
    nodes: dict[tuple[str, str | None], list[tuple[str, dict]]] = {}
    edges: dict[tuple[str, str], list[tuple[str, str, str, dict]]] = {}
    if await runner.get_node(ns, L_SCHEMA, L_SCHEMA) is not None:
        rows = [row for row in rows if row.get("label") != L_SCHEMA]
    for row in rows:
        props = {**row["props"], "ns": ns}
        if row["kind"] == "node":
            extra = props.get("type") if row["label"] == L_ENTITY else None
            nodes.setdefault((row["label"], extra), []).append((props["id"], props))
        else:
            key = (row["from_label"], row["to_label"])
            edges.setdefault(key, []).append((row["type"], row["from_id"], row["to_id"], props))
    for (label, _), batch in nodes.items():
        await _ops._precheck_nodes(runner, ns, label, batch)
    for (from_label, to_label), batch in edges.items():
        await _ops._precheck_edges(runner, ns, from_label, to_label, batch)
    for (label, extra), batch in nodes.items():
        await runner.upsert_nodes(ns, label, batch, extra_label=extra)
    for (from_label, to_label), batch in edges.items():
        await runner.create_edges(ns, from_label, to_label, batch)
    return {"nodes": sum(map(len, nodes.values())), "edges": sum(map(len, edges.values()))}


async def drop_rows(runner: Any, ns: str) -> dict[str, int]:
    """Delete every stored node of a namespace with its edges, history, tombstones, and stored schema included.

    @param runner (Any): graph runner, inside a transaction.
    @param ns (str): the namespace to drop.
    @return (dict[str, int]): the nodes deleted.
    """
    await runner.delete_nodes_by(ns, L_WRITE_GENERATION, equals={})
    deleted = 0
    for label in _SNAPSHOT_LABELS:
        deleted += await runner.delete_nodes_by(ns, label, equals={})
    return {"nodes": deleted}
