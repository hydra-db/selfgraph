from __future__ import annotations

import asyncio
import json
import os
import sqlite3
from collections.abc import Callable, Iterator, Mapping
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager, contextmanager
from functools import partial
from typing import Any

from ..errors import StoreError, TransientError, mask_uri, split_scheme
from ..ids import quote_label, require_identifier
from ..models import CypherResult, JsonValue
from ._cypher import AutoCommitStore, require_keys
from ._docrows import docs, edge_row, first_doc, merged_current_edge

__all__ = ["SQLiteStore"]

_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS nodes(ns TEXT NOT NULL, id TEXT NOT NULL, label TEXT NOT NULL, doc TEXT NOT NULL, "
    "PRIMARY KEY(ns, id)) WITHOUT ROWID",
    "CREATE INDEX IF NOT EXISTS nodes_label ON nodes(label, ns, id)",
    "CREATE TABLE IF NOT EXISTS edges(seq INTEGER PRIMARY KEY, ns TEXT NOT NULL, sid TEXT, etype TEXT NOT NULL, "
    "from_id TEXT NOT NULL, to_id TEXT NOT NULL, is_current INTEGER, revision INTEGER, doc TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS edges_sid ON edges(ns, sid, revision)",
    "CREATE INDEX IF NOT EXISTS edges_from ON edges(ns, from_id, etype)",
    "CREATE INDEX IF NOT EXISTS edges_to ON edges(ns, to_id, etype)",
)
_EDGES = "SELECT r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, r.from_id AS fa, r.to_id AS tb, r.etype AS et"
_NODES = "SELECT n.doc AS doc, n.id AS stored_id, n.ns AS stored_ns"
_JOIN = "edges r JOIN nodes a ON a.ns = r.ns AND a.id = r.from_id JOIN nodes b ON b.ns = r.ns AND b.id = r.to_id"
_BATCH = 500
_NO_CYPHER = "the sqlite store cannot run Cypher; it has no Cypher engine, so read through the typed calls"


def _jv(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, default=str)


def _path(key: str, what: str = "property name") -> str:
    return "$." + require_identifier(key, what)


def _marks(values: list[Any]) -> str:
    return ", ".join("?" * len(values))


def _flag(value: Any) -> int | None:
    return None if value is None else int(bool(value))


def _where_equals(alias: str, equals: dict | None, where: list[str], params: list[Any]) -> None:
    """Add one JSON equality clause per filter entry, in sorted key order.

    @param alias (str): the table alias whose doc column is filtered.
    @param equals (dict | None): the property filter.
    @param where (list[str]): the clauses to extend.
    @param params (list[Any]): the parameters to extend.
    @return (None): nothing.
    """
    for key, value in sorted((equals or {}).items()):
        if value is None:
            where.append(f"json_type({alias}.doc, ?) = 'null'")
            params.append(_path(key))
        elif isinstance(value, dict | list):
            where.append(f"json_extract({alias}.doc, ?) = json(?)")
            params += [_path(key), _jv(value)]
        else:
            where.append(f"json_extract({alias}.doc, ?) = ?")
            params += [_path(key), value]


def _connect(path: str) -> sqlite3.Connection:
    """Open the store's one connection, on the worker thread that runs all its statements.

    @param path (str): the database file, or ":memory:".
    @return (sqlite3.Connection): the connection, in WAL mode for a file.
    """
    conn = sqlite3.connect(path, isolation_level=None, check_same_thread=False)
    conn.execute("PRAGMA busy_timeout = 5000")
    if path != ":memory:":
        conn.execute("PRAGMA journal_mode = WAL")
    conn.row_factory = sqlite3.Row
    return conn


def _order(alias: str, column: str, order_by: str) -> str:
    """The ORDER BY term for an id column or a document property, nulls last as Cypher sorts them.

    @param alias (str): the table alias.
    @param column (str): the column that order_by "id" sorts on.
    @param order_by (str): "id" or a property name.
    @return (str): the term.
    """
    if order_by == "id":
        return f"{alias}.{column}"
    term = f"json_extract({alias}.doc, '{_path(order_by, 'order_by')}')"
    return f"{term} IS NULL, {term}"


class SQLiteStore(AutoCommitStore):
    query_labels = ()

    def __init__(self, path: str = "selfgraph.sqlite") -> None:
        """Open a SQLite store on a file path, or ":memory:" for a database that lives only in this store.

        @param path (str): the database file, created with its folder when missing.
        @return (None): nothing.
        """
        if split_scheme(path)[0]:
            raise StoreError(
                f"SQLiteStore takes a local path, not the server URI {mask_uri(path)!r}; pass a file path for SQLite",
                code="invalid_setting",
                field="uri",
            )
        path = os.path.expanduser(path) or ":memory:"
        self._worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="selfgraph-sqlite")
        try:
            if path != ":memory:":
                path = os.path.abspath(path)
                os.makedirs(os.path.dirname(path), exist_ok=True)
            self._conn = self._worker.submit(_connect, path).result()
        except (OSError, sqlite3.Error) as exc:
            self._worker.shutdown(wait=False)
            raise StoreError(f"could not open SQLite database {path!r}", code="store_unreachable") from exc
        self.path = path

    async def _off(self, fn: Callable[..., Any], *args: Any) -> Any:
        """Run SQLite work on this store's one worker thread, so a long write never blocks the event loop.

        @param fn (Callable[..., Any]): the synchronous work.
        @param args (Any): its arguments.
        @return (Any): its result.
        """
        self._require_open()
        return await asyncio.get_running_loop().run_in_executor(self._worker, partial(fn, *args))

    async def _settle(self, fn: Callable[..., Any], *args: Any, undo: Callable[[], Any] | None = None) -> Any:
        """Run SQLite work on the worker so a cancel cannot drop it, undoing it if a cancel came after it returned True.

        @param fn (Callable[..., Any]): the synchronous work.
        @param args (Any): its arguments.
        @param undo (Callable[[], Any] | None): work that reverses fn, run when a cancel arrives after fn returned True.
        @return (Any): its result.
        """
        self._require_open()
        work = asyncio.get_running_loop().run_in_executor(self._worker, partial(fn, *args))
        try:
            return await asyncio.shield(work)
        except asyncio.CancelledError:
            await asyncio.wait([work])
            if undo is not None and work.exception() is None and work.result() is True:
                await self._settle(undo)
            raise

    def _execute(self, sql: str, params: list[Any] | tuple = ()) -> sqlite3.Cursor:
        """Run one statement, turning a SQLite failure into a StoreError.

        @param sql (str): the statement.
        @param params (list[Any] | tuple): positional parameters.
        @return (sqlite3.Cursor): the cursor, with rowcount for a write.
        """
        self._require_open()
        return self._sqlite(self._conn.execute, sql, params)

    def _sqlite(self, call: Callable[..., Any], *args: Any) -> Any:
        """Run one sqlite3 call, raising TransientError for a locked database and StoreError for any other failure."""
        try:
            return call(*args)
        except sqlite3.Error as exc:
            if "database is locked" in str(exc):
                raise TransientError(
                    f"SQLite database {self.path!r} is locked by another writer", code="write_conflict"
                ) from None
            raise StoreError(f"SQLite statement failed: {exc}") from None

    def _fetch(self, sql: str, params: list[Any] | tuple = ()) -> list[dict]:
        return [dict(row) for row in self._execute(sql, params).fetchall()]

    async def _rows(self, sql: str, params: list[Any] | tuple = ()) -> list[dict]:
        return await self._off(self._fetch, sql, params)

    async def _write(self, sql: str, params: list[Any] | tuple = ()) -> int:
        return await self._off(lambda: self._execute(sql, params).rowcount)

    def _has(self, ns: str, label: str, id: str) -> bool:
        return bool(self._fetch("SELECT 1 AS x FROM nodes WHERE ns = ? AND id = ? AND label = ?", (ns, id, label)))

    def _begin(self) -> bool:
        """Open a SQLite transaction unless one is already open, which the caller then joins.

        @return (bool): True when this call opened it.
        """
        self._require_open()
        if self._conn.in_transaction:
            return False
        self._sqlite(self._conn.execute, "BEGIN IMMEDIATE")
        return True

    def _end(self, commit: bool) -> None:
        """Commit or roll back the open transaction unless the store was closed meanwhile.

        @param commit (bool): True to commit, False to roll back.
        @return (None): nothing.
        """
        if not self._closed:
            self._sqlite(self._conn.commit if commit else self._conn.rollback)

    @contextmanager
    def _atomic(self) -> Iterator[None]:
        """Run the statements inside as one SQLite transaction, joining one that is already open.

        @return (Iterator[None]): a context that commits on clean exit and rolls back on error.
        """
        began = self._begin()
        try:
            yield
        except BaseException:
            if began:
                self._end(False)
            raise
        if began:
            self._end(True)

    @asynccontextmanager
    async def transaction(self):
        """Run one write group at a time as a SQLite transaction, so an insert is all-or-nothing.

        @return (AsyncIterator[SQLiteStore]): this store, committed on clean exit and rolled back on error.
        """
        async with super().transaction():
            began = await self._settle(self._begin, undo=partial(self._end, False))
            try:
                yield self
            except BaseException:
                if began:
                    await self._settle(self._end, False)
                raise
            if began:
                await self._settle(self._end, True)

    async def run_cypher(
        self, query: str, params: Mapping[str, JsonValue] | None = None, **limits: Any
    ) -> CypherResult:
        raise StoreError(_NO_CYPHER, code="unsupported_read")

    def _create_schema(self) -> None:
        with self._atomic():
            for stmt in _SCHEMA:
                self._execute(stmt)

    async def initialize(self) -> None:
        await self._off(self._create_schema)

    async def close(self) -> None:
        if not self._closed:
            await self._off(self._conn.close)
            self._closed = True
            self._worker.shutdown(wait=False)

    async def get_node(self, ns: str, label: str, id: str) -> dict | None:
        return first_doc(
            await self._rows(f"{_NODES} FROM nodes n WHERE ns = ? AND id = ? AND label = ?", (ns, id, label))
        )

    async def node_exists(self, ns: str, label: str, id: str) -> bool:
        return await self._off(self._has, ns, label, id)

    async def nodes_exist(self, ns: str, label: str, ids: list[str]) -> set[str]:
        """Return which of the given ids exist as nodes with this label.

        @param ns (str): namespace.
        @param label (str): node label.
        @param ids (list[str]): candidate node ids.
        @return (set[str]): the ids that exist.
        """
        ids = list(dict.fromkeys(ids))
        found: set[str] = set()
        for i in range(0, len(ids), _BATCH):
            batch = ids[i : i + _BATCH]
            sql = f"SELECT id FROM nodes WHERE ns = ? AND label = ? AND id IN ({_marks(batch)})"
            rows = await self._rows(sql, [ns, label, *batch])
            found.update(r["id"] for r in rows)
        return found

    async def upsert_node(self, ns: str, label: str, id: str, props: dict, *, extra_label: str | None = None) -> None:
        await self.upsert_nodes(ns, label, [(id, props)], extra_label=extra_label)

    async def upsert_nodes(
        self, ns: str, label: str, rows: list[tuple[str, dict]], *, extra_label: str | None = None
    ) -> None:
        """Merge many nodes by namespace and id in one transaction, replacing each stored document.

        @param ns (str): namespace.
        @param label (str): node label.
        @param rows (list[tuple[str, dict]]): (node id, properties) pairs.
        @param extra_label (str | None): validated only; the node table has no second label.
        @return (None): nothing.
        """
        if extra_label is not None:
            quote_label(extra_label)
        for _, props in rows:
            require_keys(props)

        def write() -> None:
            with self._atomic():
                for id, props in rows:
                    self._execute(
                        "INSERT INTO nodes(ns, id, label, doc) VALUES (?, ?, ?, ?) "
                        "ON CONFLICT(ns, id) DO UPDATE SET label = excluded.label, doc = excluded.doc",
                        (ns, id, label, _jv(props)),
                    )

        await self._off(write)

    async def create_edges(
        self, ns: str, from_label: str, to_label: str, rows: list[tuple[str, str, str, dict]]
    ) -> None:
        """Write edges between existing nodes; a row with an id and a revision replaces that version in place.

        @param ns (str): namespace.
        @param from_label (str): source node label.
        @param to_label (str): destination node label.
        @param rows (list[tuple[str, str, str, dict]]): (edge type, source id, destination id, properties) rows.
        @return (None): nothing.
        """
        for *_, props in rows:
            require_keys(props)
        await self._off(self._write_edges, ns, from_label, to_label, rows)

    def _write_edges(self, ns: str, from_label: str, to_label: str, rows: list[tuple[str, str, str, dict]]) -> None:
        with self._atomic():
            for type, from_id, to_id, props in rows:
                if not self._has(ns, from_label, from_id) or not self._has(ns, to_label, to_id):
                    continue
                sid, rev, isc, doc = props.get("id"), props.get("revision"), _flag(props.get("is_current")), _jv(props)
                if (
                    sid is not None
                    and rev is not None
                    and self._execute(
                        "UPDATE edges SET etype = ?, is_current = ?, doc = ? "
                        "WHERE ns = ? AND sid = ? AND revision = ? AND from_id = ? AND to_id = ?",
                        (type, isc, doc, ns, sid, rev, from_id, to_id),
                    ).rowcount
                ):
                    continue
                self._execute(
                    "INSERT INTO edges(ns, sid, etype, from_id, to_id, is_current, revision, doc) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (ns, sid, type, from_id, to_id, isc, rev, doc),
                )

    async def remove_node_label(self, ns: str, label: str, id: str, drop_label: str) -> None:
        return None

    async def match_nodes(
        self,
        ns: str,
        label: str,
        *,
        equals: dict | None = None,
        any_of: dict | None = None,
        order_by: str = "id",
        skip: int = 0,
        limit: int = 1000,
        id_gt: str | None = None,
    ) -> list[dict]:
        """Read the nodes of a label matching the filters, in order and one page at a time.

        @param ns (str): namespace.
        @param label (str): node label.
        @param equals (dict | None): property name to required value.
        @param any_of (dict | None): property name to accepted values.
        @param order_by (str): "id" or a property name.
        @param skip (int): rows to skip.
        @param limit (int): most rows to return.
        @param id_gt (str | None): the id to resume after.
        @return (list[dict]): the node properties.
        """
        where = ["n.ns = ?", "n.label = ?"]
        params: list[Any] = [ns, label]
        _where_equals("n", equals, where, params)
        for key, values in sorted((any_of or {}).items()):
            values = list(values)
            if not values:
                where.append("0")
            elif require_identifier(key) == "id":
                where.append(f"n.id IN ({_marks(values)})")
                params += values
            else:
                where.append(f"json_extract(n.doc, ?) IN ({_marks(values)})")
                params += [_path(key), *values]
        if id_gt is not None:
            where.append("n.id > ?")
            params.append(id_gt)
        sql = f"{_NODES} FROM nodes n WHERE {' AND '.join(where)} ORDER BY {_order('n', 'id', order_by)}, n.id"
        return docs(await self._rows(f"{sql} LIMIT ? OFFSET ?", [*params, int(limit), int(skip)]))

    async def count_nodes_by_ns(self, label: str) -> dict[str, int]:
        """Count the nodes of a label in each namespace.

        @param label (str): node label.
        @return (dict[str, int]): the count per namespace that holds any.
        """
        rows = await self._rows("SELECT ns, count(*) AS n FROM nodes WHERE label = ? GROUP BY ns", (label,))
        return {r["ns"]: r["n"] for r in rows}

    async def count_edges_by_ns(self, from_label: str, to_label: str, *, current_only: bool = False) -> dict[str, int]:
        """Count the edges between two node labels in each namespace.

        @param from_label (str): source node label.
        @param to_label (str): destination node label.
        @param current_only (bool): count only current versions.
        @return (dict[str, int]): the count per namespace that holds any.
        """
        current = " AND r.is_current = 1" if current_only else ""
        rows = await self._rows(
            f"SELECT r.ns AS ns, count(*) AS n FROM {_JOIN} WHERE a.label = ? AND b.label = ?{current} GROUP BY r.ns",
            (from_label, to_label),
        )
        return {r["ns"]: r["n"] for r in rows}

    async def delete_node(self, ns: str, label: str, id: str) -> None:
        await self.delete_nodes(ns, label, [id])

    async def delete_nodes(self, ns: str, label: str, ids: list[str]) -> None:
        def delete() -> None:
            with self._atomic():
                for i in range(0, len(ids), _BATCH):
                    batch = ids[i : i + _BATCH]
                    marks = _marks(batch)
                    self._execute(
                        f"DELETE FROM edges WHERE ns = ? AND (from_id IN ({marks}) OR to_id IN ({marks}))",
                        [ns, *batch, *batch],
                    )
                    self._execute(f"DELETE FROM nodes WHERE ns = ? AND id IN ({marks})", [ns, *batch])

        await self._off(delete)

    async def delete_nodes_by(self, ns: str, label: str, *, equals: dict) -> int:
        """Delete the nodes of a label matching exact property values, with their edges.

        @param ns (str): namespace.
        @param label (str): node label.
        @param equals (dict): property name to required value.
        @return (int): the number of nodes deleted.
        """
        where = ["n.ns = ?", "n.label = ?"]
        params: list[Any] = [ns, label]
        _where_equals("n", equals, where, params)
        ids = [r["id"] for r in await self._rows(f"SELECT n.id AS id FROM nodes n WHERE {' AND '.join(where)}", params)]
        await self.delete_nodes(ns, label, ids)
        return len(ids)

    async def create_edge(
        self, ns: str, type: str, from_label: str, from_id: str, to_label: str, to_id: str, props: dict
    ) -> bool:
        """Write one edge when both endpoints exist with their labels.

        @param ns (str): namespace.
        @param type (str): edge type.
        @param from_label (str): source node label.
        @param from_id (str): source node id.
        @param to_label (str): destination node label.
        @param to_id (str): destination node id.
        @param props (dict): edge properties.
        @return (bool): whether both endpoints existed.
        """
        if not await self._off(lambda: self._has(ns, from_label, from_id) and self._has(ns, to_label, to_id)):
            return False
        await self.create_edges(ns, from_label, to_label, [(type, from_id, to_id, props)])
        return True

    async def get_current_edge(self, ns: str, id: str) -> dict | None:
        """Read the current version of an edge.

        @param ns (str): namespace.
        @param id (str): edge id.
        @return (dict | None): the edge, or None when no version is current.
        """
        rows = await self._rows(
            f"{_EDGES} FROM edges r WHERE r.ns = ? AND r.sid = ? AND r.is_current = 1 LIMIT 1", (ns, id)
        )
        return edge_row(rows[0]) if rows else None

    async def list_edge_versions(self, ns: str, id: str) -> list[dict]:
        """Read every version of an edge in revision order.

        @param ns (str): namespace.
        @param id (str): edge id.
        @return (list[dict]): the versions.
        """
        rows = await self._rows(
            f"{_EDGES} FROM edges r WHERE r.ns = ? AND r.sid = ? ORDER BY r.revision, r.seq", (ns, id)
        )
        return [edge_row(r) for r in rows]

    async def update_current_edge(self, ns: str, id: str, props: dict) -> None:
        """Merge properties into the current version of an edge.

        @param ns (str): namespace.
        @param id (str): edge id.
        @param props (dict): the properties to set.
        @return (None): nothing.
        """
        require_keys(props)
        merged = await merged_current_edge(self, ns, id, props)
        if merged is None:
            return
        sets, params = ["doc = ?"], [_jv(merged)]
        for field, value in (("is_current", _flag(merged.get("is_current"))), ("revision", merged.get("revision"))):
            if field in props:
                sets.append(f"{field} = ?")
                params.append(value)
        sql = f"UPDATE edges SET {', '.join(sets)} WHERE ns = ? AND sid = ? AND is_current = 1"
        await self._write(sql, [*params, ns, id])

    async def delete_edges(self, ns: str, id: str) -> int:
        return await self._write("DELETE FROM edges WHERE ns = ? AND sid = ?", (ns, id))

    async def match_edges(
        self,
        ns: str,
        *,
        from_label: str,
        to_label: str | None = None,
        type: str | None = None,
        from_id: str | None = None,
        to_id: str | None = None,
        from_in: list[str] | None = None,
        to_in: list[str] | None = None,
        current_only: bool = False,
        equals: dict | None = None,
        order_by: str = "id",
        skip: int = 0,
        limit: int = 1000,
        id_gt: str | None = None,
    ) -> list[dict]:
        """Read the edges matching the filters, in order and one page at a time.

        @param ns (str): namespace.
        @param from_label (str): source node label.
        @param to_label (str | None): destination node label, or None for any.
        @param type (str | None): edge type, or None for any.
        @param from_id (str | None): source node id.
        @param to_id (str | None): destination node id.
        @param from_in (list[str] | None): accepted source node ids.
        @param to_in (list[str] | None): accepted destination node ids.
        @param current_only (bool): read only current versions.
        @param equals (dict | None): property name to required value.
        @param order_by (str): "id", "revision", or a property name.
        @param skip (int): rows to skip.
        @param limit (int): most rows to return.
        @param id_gt (str | None): the edge id to resume after.
        @return (list[dict]): the edges.
        """
        where = ["r.ns = ?", "a.label = ?"]
        params: list[Any] = [ns, from_label]
        for clause, value in (
            ("b.label = ?", to_label),
            ("r.etype = ?", type),
            ("r.from_id = ?", from_id),
            ("r.to_id = ?", to_id),
            ("r.sid > ?", id_gt),
        ):
            if value is not None:
                where.append(clause)
                params.append(value)
        for column, values in (("r.from_id", from_in), ("r.to_id", to_in)):
            if values is not None:
                where.append(f"{column} IN ({_marks(values)})" if values else "0")
                params += values
        if current_only:
            where.append("r.is_current = 1")
        _where_equals("r", equals, where, params)
        ob = {"id": "r.sid, r.revision", "revision": "r.revision"}.get(order_by) or _order("r", "sid", order_by)
        sql = f"{_EDGES} FROM {_JOIN} WHERE {' AND '.join(where)} ORDER BY {ob}, r.from_id, r.to_id, r.etype, r.seq"
        rows = await self._rows(f"{sql} LIMIT ? OFFSET ?", [*params, int(limit), int(skip)])
        return [edge_row(r) for r in rows]

    async def child_nodes(
        self,
        ns: str,
        parent_label: str,
        parent_id: str,
        edge_type: str,
        child_label: str,
        *,
        order_by: str | None = None,
    ) -> list[dict]:
        """Read the nodes an edge type points to from one parent node.

        @param ns (str): namespace.
        @param parent_label (str): parent node label, unused since ids are unique per namespace.
        @param parent_id (str): parent node id.
        @param edge_type (str): edge type.
        @param child_label (str): child node label.
        @param order_by (str | None): a property to sort children by, or None.
        @return (list[dict]): the child node properties.
        """
        order = "" if order_by is None else f" ORDER BY {_order('n', 'id', order_by)}"
        rows = await self._rows(
            f"{_NODES} FROM edges r JOIN nodes n ON n.ns = r.ns AND n.id = r.to_id "
            f"WHERE r.ns = ? AND r.from_id = ? AND r.etype = ? AND n.label = ?{order}",
            (ns, parent_id, edge_type, child_label),
        )
        return docs(rows)

    async def delete_edges_touching_by_type(self, ns: str, label: str, id: str, type: str) -> None:
        await self._write(
            "DELETE FROM edges WHERE ns = ? AND etype = ? AND (from_id = ? OR to_id = ?)", (ns, type, id, id)
        )
