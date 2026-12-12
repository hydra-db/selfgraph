from __future__ import annotations

import asyncio

import pytest
from helpers import KUZU, EmbeddedStore

from selfgraph import SelfGraph

pytestmark = pytest.mark.skipif(not KUZU, reason="KuzuStore connection reuse is Kuzu's")


def test_adjacent_writes_share_execution():
    async def check():
        store = EmbeddedStore(":memory:", max_db_size=1 << 30, buffer_pool_size=64 << 20)
        graph = SelfGraph(store=store, resolver="exact")
        try:
            await graph.initialize()
            writes = []
            plan = store._plan

            def counted(conn, query):
                if "MERGE " in query:
                    writes.append(query)
                return plan(conn, query)

            store._plan = counted
            result = await graph.insert.facts(
                {
                    "entities": [{"type": "T", "name": name} for name in ("c", "a", "b")],
                    "relations": [{"from_entity": "t:a", "type": "LINK", "to_entity": "t:b"}],
                },
                source_id="source",
            )
            assert [entity.id for entity in result.entities] == ["t:c", "t:a", "t:b"]
            assert len(writes) == 6
            assert (await graph.entities.get("t:a")).source_count == 1
            rows = await store.match_nodes(
                "default", "Entity", any_of={"id": ["t:c", "t:a", "t:a", "t:b"]}, skip=1, limit=1
            )
            assert [row["id"] for row in rows] == ["t:b"]
            async with store.transaction():
                await store.create_edges("default", "Entity", "Entity", [("LINK", "t:missing", "t:b", {})])
                await store.upsert_nodes("default", "Evidence", [("e:test", {"id": "e:test", "ns": "default"})])
            assert await store.node_exists("default", "Evidence", "e:test")
        finally:
            await graph.close()

    asyncio.run(check())


def test_read_reuses_connection_at_rotation_boundary():
    async def check():
        store = EmbeddedStore(":memory:", max_db_size=1 << 30, buffer_pool_size=64 << 20)
        graph = SelfGraph(store=store, resolver="exact")
        try:
            await graph.insert.facts({"entities": [{"type": "T", "name": "a"}]})
            conn = store._conn
            store._statements = 499
            await graph.neighbors("t:a")
            assert store._conn is conn
            await store.get_node("default", "Entity", "t:a")
            assert store._conn is not conn
        finally:
            await graph.close()

    asyncio.run(check())


def test_multi_statement_read_keeps_one_connection():
    async def check():
        store = EmbeddedStore(":memory:", max_db_size=1 << 30, buffer_pool_size=64 << 20)
        graph = SelfGraph(store=store, resolver="exact")
        try:
            await graph.insert.facts(
                {
                    "entities": [{"type": "T", "name": "a"}, {"type": "T", "name": "b"}],
                    "relations": [{"from_entity": "t:a", "type": "LINK", "to_entity": "t:b"}],
                }
            )
            conn = store._conn
            store._statements = 499
            facts = await graph.export_facts()
            assert store._conn is conn
            assert [entity["id"] for entity in facts["entities"]] == ["t:a", "t:b"]
        finally:
            await graph.close()

    asyncio.run(check())


def test_independent_read_does_not_rotate_during_pinned_read():
    async def check():
        store = EmbeddedStore(":memory:", max_db_size=1 << 30, buffer_pool_size=64 << 20)
        graph = SelfGraph(store=store, resolver="exact")
        try:
            await graph.insert.facts({"entities": [{"type": "T", "name": "a"}, {"type": "T", "name": "b"}]})
            conn = store._conn
            store._statements = 499
            paused = asyncio.Event()
            resume = asyncio.Event()
            original = store._execute
            state = {"gated": False}

            async def gated(query, params=None, *, raw=False):
                result = await original(query, params, raw=raw)
                if not state["gated"] and store._statements >= 500:
                    state["gated"] = True
                    paused.set()
                    await resume.wait()
                return result

            store._execute = gated
            walk = asyncio.create_task(graph.neighbors("t:a"))
            await paused.wait()
            await store.get_node("default", "Entity", "t:b")
            assert store._conn is conn
            assert store._leases > 0
            resume.set()
            assert (await walk).start.id == "t:a"
            assert store._conn is conn
        finally:
            await graph.close()

    asyncio.run(check())
