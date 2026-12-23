from __future__ import annotations

import os

import pytest
from helpers import KUZU, EmbeddedStore, run

from selfgraph import SelfGraph, _ops

pytestmark = pytest.mark.skipif(not KUZU, reason="the write token table is KuzuStore's")

LABEL = "WriteGeneration"
OLD = f"{LABEL}3"


def _graph(path, **options) -> SelfGraph:
    return SelfGraph(store=EmbeddedStore(str(path), max_db_size=1 << 32, **options))


async def _add(path, name: str) -> None:
    async with _graph(path) as g:
        await g.entities.create(name, "Person")


async def _count(g: SelfGraph, table: str) -> int:
    rows = (
        await g.store.run_cypher(f"MATCH (n:{table}) WHERE n.label = $label RETURN count(*) AS n", {"label": LABEL})
    ).rows
    return rows[0]["n"]


async def _old_write(g: SelfGraph) -> None:
    """Store a write token in the node table, as a write by a build before the token table does.

    @param g (SelfGraph): the open graph.
    @return (None): nothing.
    """
    await g.store.run_cypher(
        "CREATE (n:N {pk: $pk, id: $id, ns: $ns, label: $label, doc: $doc})",
        {
            "pk": f"{g.namespace}\x00{OLD}",
            "id": OLD,
            "ns": g.namespace,
            "label": LABEL,
            "doc": f'{{"id": "{OLD}", "token": "{"0" * 32}"}}',
        },
    )


async def _stored_as_nodes(path) -> None:
    """Rebuild a file as builds before the token table left it, its tokens in the node table.

    @param path (Path): the database file.
    @return (None): nothing.
    """
    await _add(path, "Ann")
    async with _graph(path) as g:
        await g.store.run_cypher("DROP TABLE WriteGeneration")
        await _old_write(g)


def test_small_writes_do_not_rewrite_the_document_column(tmp_path):
    path = tmp_path / "g.db"

    async def check():
        async with _graph(path) as g:
            await g.insert.facts(
                {
                    "entities": [
                        {"type": "Service", "name": f"s{i}", "properties": {"doc": "x" * 4000}} for i in range(1000)
                    ]
                }
            )
        await _add(path, "first")
        before = os.path.getsize(path)
        for i in range(8):
            await _add(path, f"p{i}")
        assert os.path.getsize(path) - before < 2_000_000

    run(check())


def test_a_write_stores_its_tokens_outside_the_node_table_and_a_drop_clears_them(tmp_path):
    async def check():
        async with _graph(tmp_path / "g.db") as g:
            other = SelfGraph(store=g.store, namespace="other")
            await other.entities.create("Bob", "Person")
            kept = await _ops.write_generation(g.store, "other")
            seen = set()
            for i in range(3):
                await g.entities.create(f"p{i}", "Person")
                seen.add(await _ops.write_generation(g.store, g.namespace))
            assert len(seen) == 3 and None not in seen
            assert await _count(g, "N") == 0
            await g.drop_namespace()
            assert await _ops.write_generation(g.store, g.namespace) is None
            assert await _ops.write_generation(g.store, "other") == kept
            assert await _count(g, LABEL) == await g.store.count_nodes_in_ns("other", LABEL)

    run(check())


def test_token_rows_read_the_same_through_every_node_read(tmp_path):
    async def check():
        async with _graph(tmp_path / "g.db") as g:
            store, ns, rows = g.store, g.namespace, [{"id": f"{LABEL}{i}", "token": f"{i}" * 32} for i in (1, 2)]
            await store.upsert_nodes(ns, LABEL, [(row["id"], row) for row in rows])
            first, ids = rows[0]["id"], [row["id"] for row in rows]
            assert await _count(g, LABEL) == 2
            assert await store.match_nodes(ns, LABEL) == rows
            assert await store.match_nodes(ns, LABEL, equals={"token": "2" * 32}) == rows[1:]
            assert [page async for page in store.iter_nodes(ns, LABEL)] == [rows]
            assert await store.get_node(ns, LABEL, first) == rows[0]
            assert await store.node_exists(ns, LABEL, first)
            assert await store.nodes_exist(ns, LABEL, [*ids, "x"]) == set(ids)
            assert await store.count_nodes_by_ns(LABEL) == {ns: 2}
            await store.delete_nodes(ns, LABEL, [first])
            assert await store.match_nodes(ns, LABEL) == rows[1:]

    run(check())


def test_a_file_with_tokens_in_the_node_table_moves_them_and_changes_them_on_a_write(tmp_path):
    path = tmp_path / "g.db"

    async def check():
        await _stored_as_nodes(path)
        async with _graph(path) as g:
            held = await _ops.write_generation(g.store, g.namespace)
            assert held is not None and held.startswith(f"{OLD}=")
            assert (await _count(g, "N"), await _count(g, LABEL)) == (0, 1)
            await g.entities.create("Bob", "Person")
            assert await _ops.write_generation(g.store, g.namespace) != held
            assert {h.entity.name for h in (await g.search("bob ann")).hits} == {"Ann", "Bob"}
            await g.drop_namespace()
            assert (await _count(g, "N"), await _count(g, LABEL)) == (0, 0)

    run(check())


def test_a_write_by_an_older_build_to_an_upgraded_file_changes_its_token(tmp_path):
    path = tmp_path / "g.db"

    async def check():
        await _stored_as_nodes(path)
        async with _graph(path) as g:
            held = await _ops.write_generation(g.store, g.namespace)
            await _old_write(g)
        async with _graph(path) as g:
            moved = await _ops.write_generation(g.store, g.namespace)
            assert moved != held and moved.startswith(f"{OLD}=")
            assert (await _count(g, "N"), await _count(g, LABEL)) == (0, 1)

    run(check())


def test_a_file_with_tokens_in_the_node_table_reads_them_read_only(tmp_path):
    path = tmp_path / "g.db"

    async def check():
        await _stored_as_nodes(path)
        async with _graph(path, read_only=True) as g:
            assert await _ops.write_generation(g.store, g.namespace) == f"{OLD}={'0' * 32}"
            assert [h.entity.name for h in (await g.search("ann")).hits] == ["Ann"]

    run(check())
