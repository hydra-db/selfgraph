import inspect

import pytest
from helpers import AB_FACTS, make_store, unique_ns

from selfgraph import SelfGraph, SyncSelfGraph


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
