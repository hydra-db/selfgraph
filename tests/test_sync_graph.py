import inspect

import pytest
from helpers import AB_FACTS, make_store, unique_ns

from selfgraph import SelfGraph, SQLiteStore, SyncSelfGraph, ValidationError


def methods(cls):
    """Map each public method of a class to its signature.

    @param cls (type): the class.
    @return (dict[str, inspect.Signature]): the signature of every public callable.
    """
    return {
        name: inspect.signature(getattr(cls, name))
        for name in dir(cls)
        if not name.startswith("_") and callable(getattr(cls, name))
    }


def blocking(sig, owner):
    """Rewrite an async method's signature as its blocking mirror should read.

    @param sig (inspect.Signature): the async signature.
    @param owner (str): the async class name, which the mirror returns as its sync class.
    @return (inspect.Signature): the same parameters, returning an Iterator for an AsyncIterator and the sync class for the async one.
    """
    ret = sig.return_annotation
    if ret == owner:
        ret = f"Sync{owner}"
    elif ret.startswith("AsyncIterator["):
        ret = ret.removeprefix("Async")
    return sig.replace(return_annotation=ret)


def mirrored(async_obj, sync_obj):
    """Collect every public method whose blocking mirror is missing or has another signature.

    @param async_obj (Any): the async graph or resource.
    @param sync_obj (Any): its blocking mirror.
    @return (dict[str, tuple]): each drifted name with the expected and the actual signature.
    """
    want = {name: blocking(sig, type(async_obj).__name__) for name, sig in methods(type(async_obj)).items()}
    have = methods(type(sync_obj))
    return {
        name: (want.get(name), have.get(name)) for name in want.keys() | have.keys() if want.get(name) != have.get(name)
    }


def test_sync_graph_mirrors_every_public_method_signature_and_result_type():
    graph = SelfGraph(SQLiteStore(":memory:"))
    sync = SyncSelfGraph(SQLiteStore(":memory:"))
    try:
        assert mirrored(graph, sync).keys() == {"from_graph"}
        attrs = {name for name in vars(graph) if not name.startswith("_")}
        assert attrs == {name for name in vars(sync) if not name.startswith("_")}
        resources = [name for name in sorted(attrs) if type(getattr(sync, name)) is not type(getattr(graph, name))]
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
        props = {name for name, value in vars(SelfGraph).items() if isinstance(value, property) and name[0] != "_"}
        assert props | {"graph"} == {name for name, value in vars(SyncSelfGraph).items() if isinstance(value, property)}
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
        assert sync.graph is graph
        assert (sync.namespace, sync.store) == (graph.namespace, graph.store)
        assert sync.entities.get("t:a").name == "A"
    with pytest.raises(ValidationError) as err:
        SyncSelfGraph.from_graph(sync)  # type: ignore[arg-type]
    assert err.value.field == "graph"
