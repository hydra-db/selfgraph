import asyncio
import inspect
import threading
import time
from collections.abc import AsyncIterator, Iterator
from typing import get_args, get_origin

import pytest
from helpers import AB_FACTS, make_store, unique_ns

from selfgraph import SelfGraph, SQLiteStore, SyncSelfGraph, ValidationError
from selfgraph._telemetry import UsageReporter


def methods(cls):
    return {
        n: inspect.signature(getattr(cls, n)) for n in dir(cls) if not n.startswith("_") and callable(getattr(cls, n))
    }


def blocking(sig, owner):
    ret = sig.return_annotation
    if ret == owner:
        ret = f"Sync{owner}"
    elif get_origin(ret) is AsyncIterator:
        ret = Iterator[get_args(ret)[0]]
    elif isinstance(ret, str) and ret.startswith("AsyncIterator["):
        ret = ret.removeprefix("Async")
    return sig.replace(return_annotation=ret)


def mirrored(async_obj, sync_obj):
    want = {n: blocking(sig, type(async_obj).__name__) for n, sig in methods(type(async_obj)).items()}
    have = methods(type(sync_obj))
    return {n: (want.get(n), have.get(n)) for n in want.keys() | have.keys() if want.get(n) != have.get(n)}


def test_sync_graph_mirrors_every_public_method_signature_and_result_type():
    graph = SelfGraph(SQLiteStore(":memory:"))
    sync = SyncSelfGraph(SQLiteStore(":memory:"))
    try:
        assert mirrored(graph, sync).keys() == {"from_graph"}
        attrs = {n for n in vars(graph) if not n.startswith("_")}
        assert attrs == {n for n in vars(sync) if not n.startswith("_")}
        resources = [n for n in sorted(attrs) if type(getattr(sync, n)) is not type(getattr(graph, n))]
        assert resources == [
            "code",
            "content",
            "decisions",
            "entities",
            "insert",
            "maintenance",
            "preferences",
            "relations",
            "sources",
        ]
        for name in resources:
            assert mirrored(getattr(graph, name), getattr(sync, name)) == {}, name
        props = {n for n, v in vars(SelfGraph).items() if isinstance(v, property) and n[0] != "_"}
        assert props | {"graph"} == {n for n, v in vars(SyncSelfGraph).items() if isinstance(v, property)}
    finally:
        sync.close()


def test_sync_graph_methods_block_and_return_the_async_results():
    with SyncSelfGraph(store=make_store(), namespace=unique_ns("sync-typed")) as sync:
        sync.insert.facts(AB_FACTS)
        ids = sorted(e.id for e in sync.entities.iterate())
        assert sync.entities.get(ids[0]).id == ids[0]
        assert [r.id for r in sync.relations.iterate()] == ["relation:ab"]
        assert sync.search("A").hits
        assert sorted(e.id for e in sync.export_facts().entities) == ids
        with pytest.raises(TypeError):
            sync.entities.get()
    assert str(inspect.signature(sync.search)) == str(inspect.signature(SelfGraph(make_store()).search))


def test_sync_graph_wraps_a_selfgraph_and_hands_it_back():
    graph = SelfGraph(make_store(), namespace=unique_ns("sync-bridge"))
    with SyncSelfGraph.from_graph(graph) as sync:
        sync.insert.facts(AB_FACTS)
        assert sync.graph is graph and (sync.namespace, sync.store) == (graph.namespace, graph.store)
        assert sync.entities.get("t:a").name == "A"
    with pytest.raises(ValidationError) as err:
        SyncSelfGraph.from_graph(sync)  # type: ignore[arg-type]
    assert err.value.field == "graph"


@pytest.mark.parametrize("sync_closes", [True, False])
def test_a_shared_graph_with_telemetry_closes_from_either_side(monkeypatch, sync_closes):
    monkeypatch.setattr(UsageReporter, "_hand_off", lambda self, payload: object())
    graph = SelfGraph(SQLiteStore(":memory:"))
    graph._telemetry = UsageReporter("http://127.0.0.1:9/")
    sync = SyncSelfGraph.from_graph(graph)

    async def body():
        if sync_closes:
            await graph.search("ann")
            sync.close()
        else:
            sync.search("ann")
            await graph.close()
            sync.close()
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        return graph._telemetry.task

    assert asyncio.run(body()).cancelled()


def test_closing_the_wrapper_waits_for_a_read_on_another_loop():
    graph = SelfGraph(make_store(), namespace=unique_ns("sync-wait"))
    sync = SyncSelfGraph.from_graph(graph)
    sync.insert.facts(AB_FACTS)
    entered, found = threading.Event(), []

    async def read():
        async with graph._writing(read=True):
            entered.set()
            await asyncio.sleep(0.3)
            found.append("read")

    reader = threading.Thread(target=lambda: asyncio.run(read()))
    reader.start()
    entered.wait()
    started = time.monotonic()
    sync.close()
    assert found == ["read"] and time.monotonic() - started < 10
    reader.join()
