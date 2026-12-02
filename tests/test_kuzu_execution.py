from __future__ import annotations

import asyncio

from selfgraph import KuzuStore, SelfGraph


def test_adjacent_writes_share_execution():
    async def check():
        store = KuzuStore(":memory:", max_db_size=1 << 30, buffer_pool_size=64 << 20)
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
            assert len(writes) == 5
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
        store = KuzuStore(":memory:", max_db_size=1 << 30, buffer_pool_size=64 << 20)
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
