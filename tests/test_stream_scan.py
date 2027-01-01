from __future__ import annotations

import asyncio

import pytest
from helpers import KUZU, EmbeddedStore

from selfgraph import SelfGraph
from selfgraph._maintenance import scan_entities, scan_relations

pytestmark = pytest.mark.skipif(not KUZU, reason="the one-query scan is KuzuStore's iter_nodes and iter_edges")

FACTS = {
    "entities": [{"type": "Person", "name": f"P{i:04d}"} for i in range(1201)],
    "relations": [
        {"from_entity": f"person:p{i:04d}", "type": "KNOWS", "to_entity": f"person:p{i + 1:04d}"} for i in range(1100)
    ],
}


def _counted(store):
    calls = []
    execute = store._execute

    async def counted(query, params=None, **kwargs):
        calls.append(query)
        return await execute(query, params, **kwargs)

    store._execute = counted
    return calls


async def _reads(graph):
    store, ns = graph.store, graph.namespace
    calls = _counted(store)
    graph._seed_index.clear()
    graph._answer_index.clear()
    out = {}
    for name, read in (
        ("entities", lambda: scan_entities(store, ns)),
        ("relations", lambda: scan_relations(store, ns)),
        ("answerable", lambda: graph.check_answerable("who knows P0005")),
        ("retrieve", lambda: graph.retrieve("P0005", depth=1)),
        ("diff", lambda: graph.diff("2000-01-01T00:00:00Z", "2999-01-01T00:00:00Z")),
    ):
        calls.clear()
        result = await read()
        out[name] = (result, len(calls))
    del store._execute
    return out


def test_whole_namespace_scans_read_kuzu_once():
    async def check():
        store = EmbeddedStore(":memory:", max_db_size=1 << 30, buffer_pool_size=256 << 20)
        graph = SelfGraph(store=store, resolver="exact")
        try:
            await graph.insert.facts(FACTS)
            streamed = await _reads(graph)
            store.iter_nodes = store.iter_edges = None
            paged = await _reads(graph)
        finally:
            await graph.close()
        for name in streamed:
            assert streamed[name][0] == paged[name][0], name
        assert len(streamed["entities"][0]) == 1201
        assert len(streamed["relations"][0]) == 1100
        assert streamed["entities"][1] == 1
        assert streamed["relations"][1] == 1
        assert paged["entities"][1] == 3
        assert paged["relations"][1] == 3
        assert streamed["answerable"][1] < paged["answerable"][1]
        assert streamed["diff"][1] < paged["diff"][1]

    asyncio.run(check())
