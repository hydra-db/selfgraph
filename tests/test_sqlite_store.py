import asyncio
import sqlite3
import threading

import pytest
from helpers import AB_FACTS, run

from selfgraph import SelfGraph, SQLiteStore
from selfgraph.errors import StoreError, TransientError


def test_sqlite_store_persists_a_graph_across_reopen(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    g = SelfGraph(store=SQLiteStore(path), namespace="sq")
    run(g.initialize())
    run(g.insert.facts(AB_FACTS))
    run(g.close())
    again = SelfGraph(store=SQLiteStore(path), namespace="sq")
    run(again.initialize())
    assert run(again.entities.get("t:a")).name == "A"
    assert run(again.relations.get("relation:ab")).to_entity == "t:b"
    assert [r.id for r in run(again.neighbors("t:a")).relations] == ["relation:ab"]
    run(again.close())


def test_sqlite_store_rolls_back_a_failed_transaction_and_refuses_cypher():
    store = SQLiteStore(":memory:")
    run(store.initialize())

    async def fail():
        async with store.transaction() as tx:
            await tx.upsert_node("ns", "Entity", "x:y", {"id": "x:y", "ns": "ns"})
            raise RuntimeError("boom")

    with pytest.raises(RuntimeError):
        run(fail())
    assert run(store.get_node("ns", "Entity", "x:y")) is None
    with pytest.raises(StoreError) as exc:
        run(store.run_cypher("RETURN 1"))
    assert exc.value.code == "unsupported_read"
    with pytest.raises(StoreError) as exc:
        SQLiteStore("bolt://localhost:7687")
    assert (exc.value.code, exc.value.field) == ("invalid_setting", "uri")
    run(store.close())


def _lock(store):
    store._conn.execute("PRAGMA busy_timeout = 0")
    holder = sqlite3.connect(store.path, isolation_level=None, check_same_thread=False)
    holder.execute("BEGIN IMMEDIATE")
    return holder


def test_sqlite_store_maps_a_locked_database_to_a_retryable_write_conflict(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    store = SQLiteStore(path)
    run(store.initialize())
    holder = _lock(store)
    with pytest.raises(TransientError) as exc:
        run(store.upsert_node("ns", "Entity", "x:y", {"id": "x:y", "ns": "ns"}))
    assert exc.value.code == "write_conflict"
    assert path in str(exc.value)
    assert exc.value.hint.startswith("A concurrent write conflicted")
    holder.rollback()
    holder.close()
    run(store.close())


def test_sqlite_store_write_retries_until_another_writer_releases_the_lock(tmp_path):
    g = SelfGraph(store=SQLiteStore(str(tmp_path / "graph.sqlite")), namespace="sq")
    run(g.initialize())
    holder = _lock(g.store)
    release = threading.Timer(0.1, holder.rollback)
    release.start()
    run(g.insert.facts(AB_FACTS))
    release.join()
    holder.close()
    assert run(g.entities.get("t:a")).name == "A"
    run(g.close())


def test_sqlite_store_serves_a_read_while_a_large_write_runs(tmp_path):
    g = SelfGraph(store=SQLiteStore(str(tmp_path / "graph.sqlite")), namespace="sq")
    run(g.insert.facts({"entities": [{"type": "Person", "name": "P0"}]}))
    people = [{"type": "Person", "name": f"P{i}"} for i in range(1, 2001)]
    knows = [{"from_entity": f"person:p{i}", "type": "KNOWS", "to_entity": f"person:p{i + 1}"} for i in range(1, 2000)]

    async def read_during_write():
        write = asyncio.create_task(g.insert.facts({"entities": people, "relations": knows}))
        await asyncio.sleep(0)
        read = await g.entities.get("person:p0")
        return read.name, write.done(), len((await write).relations)

    assert run(read_during_write()) == ("P0", False, 1999)
    run(g.close())


def test_sqlite_store_cancelled_while_waiting_to_begin_leaves_no_open_transaction(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    g = SelfGraph(store=SQLiteStore(path), namespace="sq")
    run(g.initialize())
    holder = sqlite3.connect(path, isolation_level=None, check_same_thread=False)
    holder.execute("BEGIN IMMEDIATE")
    release = threading.Timer(0.5, holder.commit)
    release.start()

    async def cancel_then_write():
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(g.insert.facts({"entities": [{"type": "Person", "name": "A"}]}), 0.1)
        await asyncio.sleep(0.6)
        await g.insert.facts({"entities": [{"type": "Person", "name": "B"}]})
        return g.store._conn.in_transaction

    assert run(cancel_then_write()) is False
    release.join()
    holder.close()
    run(g.close())
    again = SelfGraph(store=SQLiteStore(path), namespace="sq")
    assert run(again.entities.get("person:b")).name == "B"
    run(again.close())


def test_sqlite_store_cancelled_while_its_commit_is_queued_still_commits(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    store = SQLiteStore(path)
    run(store.initialize())
    gate = threading.Event()

    async def cancel_before_commit():
        async def write():
            async with store.transaction() as tx:
                await tx.upsert_node("ns", "Entity", "x:y", {"id": "x:y", "ns": "ns"})
                store._worker.submit(gate.wait)

        task = asyncio.create_task(write())
        await asyncio.sleep(0.05)
        task.cancel()
        await asyncio.sleep(0.05)
        gate.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        return store._conn.in_transaction

    assert run(cancel_before_commit()) is False
    run(store.close())
    again = SQLiteStore(path)
    assert run(again.get_node("ns", "Entity", "x:y")) is not None
    run(again.close())
