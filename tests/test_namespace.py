import asyncio
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from threading import Event

import pytest
from helpers import make_store, new_graph, run, unique_ns

from selfgraph import Schema, SelfGraph, StoreError, SyncSelfGraph, ValidationError
from selfgraph.errors import CLOSED_WRITE_MESSAGE


def test_transaction_rolls_back_on_error():
    g = new_graph()
    run(g.entities.create("A", "T", id="t:a"))
    with pytest.raises(ValidationError):
        run(
            g.insert.facts(
                {
                    "entities": [{"id": "t:b", "type": "T", "name": "B"}],
                    "relations": [{"from_entity": "t:b", "type": "R", "to_entity": "t:ghost"}],
                }
            )
        )
    assert run(g.entities.get("t:b")) is None


def test_calls_after_close_raise_store_error():
    g = new_graph()
    run(g.close())
    run(g.close())
    for call in (g.entities.get("person:x"), g.entities.create("X", "Person"), g.initialize()):
        with pytest.raises(StoreError, match="closed") as err:
            run(call)
        assert err.value.code == "graph_closed"


def test_sync_graph_exposes_schema_and_raises_after_close():
    schema = {"entities": [{"name": "Person"}]}
    g = SyncSelfGraph(store=make_store(), schema=schema)
    assert g.schema == Schema.model_validate(schema)
    g.close()
    g.close()
    with pytest.raises(StoreError, match="closed"):
        g.entities.get("person:x")


@pytest.mark.parametrize("inside_loop", [False, True])
def test_sync_graph_serializes_calls_from_threads(inside_loop):
    with SyncSelfGraph(store=make_store(), namespace=unique_ns("sync-threads")) as g:
        entity = g.entities.create("Ann", "Person")
        entered, release, second_started = Event(), Event(), Event()
        original = g.store.get_node

        async def delayed(*args, **kwargs):
            entered.set()
            await asyncio.to_thread(release.wait)
            return await original(*args, **kwargs)

        g.store.get_node = delayed

        def get():
            if inside_loop:

                async def nested():
                    return g.entities.get(entity.id)

                return asyncio.run(nested())
            return g.entities.get(entity.id)

        def second_get():
            second_started.set()
            return get()

        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(get)
            try:
                assert entered.wait(2)
                second = pool.submit(second_get)
                assert second_started.wait(2)
                time.sleep(0.05)
                assert not second.done()
            finally:
                release.set()
            assert first.result().id == entity.id
            assert second.result().id == entity.id


def _gated(g: SelfGraph) -> tuple[asyncio.Event, asyncio.Event]:
    """Hold every write of g inside its open transaction until the returned gate is set.

    @param g (SelfGraph): the graph whose store is wrapped.
    @return (tuple[asyncio.Event, asyncio.Event]): the event set once a write is inside, and the gate.
    """
    entered, gate = asyncio.Event(), asyncio.Event()
    inner = g.store.transaction

    @asynccontextmanager
    async def transaction():
        """Open the real transaction, then wait at the gate. @return (Any): the transaction."""
        async with inner() as tx:
            entered.set()
            await gate.wait()
            yield tx

    g.store.transaction = transaction
    return entered, gate


def _held(owner, name: str) -> tuple[asyncio.Event, asyncio.Event]:
    """Make owner's async method wait at a gate before it runs.

    @param owner (Any): the object whose method is wrapped.
    @param name (str): the method's name.
    @return (tuple[asyncio.Event, asyncio.Event]): the event set once the method is called, and the gate.
    """
    entered, gate = asyncio.Event(), asyncio.Event()
    inner = getattr(owner, name)

    async def held(*args, **kwargs):
        """Wait at the gate, then run the method. @return (Any): its result."""
        entered.set()
        await gate.wait()
        return await inner(*args, **kwargs)

    setattr(owner, name, held)
    return entered, gate


def test_cancelled_close_still_closes_the_store(monkeypatch):
    g = new_graph(namespace=unique_ns("close-cancel"))
    closed = []
    store_close = g.store.close

    async def close():
        """Record the store close, then close it. @return (None): nothing."""
        closed.append(True)
        await store_close()

    monkeypatch.setattr(g.store, "close", close)

    async def body():
        entered, gate = _gated(g)
        write = asyncio.create_task(g.entities.create("Ann", "Person"))
        await entered.wait()
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(g.close(), 0.05)
        assert closed == [True]
        gate.set()
        with pytest.raises(StoreError) as err:
            await write
        assert (err.value.code, str(err.value)) == ("graph_closed", CLOSED_WRITE_MESSAGE)

    run(body())
