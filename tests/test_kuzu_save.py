from __future__ import annotations

import asyncio
import os
import signal
import subprocess
import sys
from pathlib import Path

import pytest
from helpers import KUZU, LADYBUG

import selfgraph
from selfgraph import KuzuStore, SelfGraph
from selfgraph.errors import StoreError
from selfgraph.stores import kuzu as engine

pytestmark = pytest.mark.skipif(not KUZU or LADYBUG, reason="only Kuzu's own checkpoint is unsafe")

SMALL = {"max_db_size": 1 << 32, "buffer_pool_size": 64 << 20}
SCRIPT = """
import asyncio, gc, os, random, signal, sys
from selfgraph import KuzuStore, SelfGraph

path = sys.argv[1]
store = KuzuStore(path, max_db_size=1 << 32, buffer_pool_size=64 << 20)
graph = SelfGraph(store)
opened = [store._db]

def saves():
    if store._db is not opened[-1]:
        opened.append(store._db)
    return len(opened) - 1

async def fill(tag, count=4):
    for i in range(count):
        await graph.entities.create(f"{tag}{i}", "Note", properties={"text": "z" * 60000})
        saves()

async def people():
    for name in ("Ann", "Bob", "Cy"):
        await graph.entities.create(name, "Person")
    await graph.relations.create("person:ann", "KNOWS", "person:bob")

async def links():
    return sorted((r.from_entity, r.to_entity) for r in (await graph.relations.list(limit=1000)).items)
"""


def child(tmp_path, body: str) -> subprocess.CompletedProcess[str]:
    argv = [sys.executable, "-c", SCRIPT + body, str(tmp_path / "g.kuzu")]
    env = {**os.environ, "PYTHONPATH": str(Path(selfgraph.__file__).parents[1])}
    return subprocess.run(argv, capture_output=True, text=True, timeout=120, env=env)


async def write(graph: SelfGraph, tag: str, count: int = 4, size: int = 60000) -> None:
    for i in range(count):
        await graph.entities.create(f"{tag}{i}", "Note", properties={"text": "z" * size})


def test_a_relation_added_and_deleted_between_two_saves_does_not_crash(tmp_path):
    done = child(
        tmp_path,
        """
async def main():
    await people()
    await fill("a")
    try:
        await graph.run_cypher("MATCH (n:N) RETURN n.doc AS doc", max_rows=1)
    except Exception as exc:
        held = exc
    added = await graph.relations.create("person:ann", "LIKES", "person:cy")
    await graph.relations.delete(added.id)
    await fill("b")
    del held
    gc.collect()
    print(await links())
    await graph.relations.create("person:bob", "KNOWS", "person:cy")
    await fill("c")
    print(await links(), saves() >= 3)
    await graph.close()
asyncio.run(main())
""",
    )
    assert done.returncode == 0, done.stderr
    first, second = "('person:ann', 'person:bob')", "('person:bob', 'person:cy')"
    assert done.stdout == f"[{first}]\n[{first}, {second}] True\n"


def test_a_raw_checkpoint_does_not_crash_the_next_read(tmp_path):
    done = child(
        tmp_path,
        """
async def main():
    await people()
    await graph.run_cypher("CHECKPOINT")
    added = await graph.relations.create("person:ann", "LIKES", "person:cy")
    await graph.relations.delete(added.id)
    await graph.run_cypher("CHECKPOINT")
    print(await links())
    await graph.close()
asyncio.run(main())
""",
    )
    assert done.returncode == 0, done.stderr
    assert done.stdout == "[('person:ann', 'person:bob')]\n"


def test_random_relation_changes_match_a_dict_and_keep_the_log_small(tmp_path):
    done = child(
        tmp_path,
        """
async def main():
    pick = random.Random(1857)
    await graph.insert.facts({"entities": [{"type": "P", "name": f"p{i}"} for i in range(12)]})
    live, peak = {}, 0
    for step in range(160):
        roll = pick.random()
        if roll < 0.5 or not live:
            a, b = pick.sample(range(12), 2)
            made = await graph.relations.create(f"p:p{a}", f"T{step}", f"p:p{b}", properties={"text": "z" * 6000})
            live[made.id] = (a, b, None)
        elif roll < 0.8:
            gone = pick.choice(sorted(live))
            await graph.relations.delete(gone)
            del live[gone]
        else:
            seen = pick.choice(sorted(live))
            await graph.relations.update(seen, set_properties={"step": step})
            live[seen] = (*live[seen][:2], step)
        saves()
        peak = max(peak, os.path.getsize(path + ".wal") if os.path.exists(path + ".wal") else 0)
        if step % 20 == 19:
            rows = (await graph.relations.list(limit=1000)).items
            found = {r.id: (int(r.from_entity[3:]), int(r.to_entity[3:]), r.properties.get("step")) for r in rows}
            assert found == live, step
    print(saves() >= 3, peak < 512 * 1024)
    await graph.close()
asyncio.run(main())
""",
    )
    assert done.returncode == 0, done.stderr
    assert done.stdout == "True True\n"


def test_a_save_that_needs_more_memory_than_the_pool_keeps_every_document_and_empties_the_log(tmp_path):
    done = child(
        tmp_path,
        """
async def main():
    await store.close()
    async with SelfGraph(KuzuStore(path, max_db_size=1 << 32)) as big:
        for a in range(0, 1000, 250):
            notes = [{"type": "Note", "name": f"n{i}", "properties": {"text": "z" * 10000}} for i in range(a, a + 250)]
            await big.insert.facts({"entities": notes})
    async with SelfGraph(KuzuStore(path, max_db_size=1 << 32, buffer_pool_size=40 << 20)) as small:
        for i in range(12):
            await small.entities.update(f"note:n{i}", properties={"text": f"edit {i}" + "y" * 20000})
        assert os.path.getsize(path + ".wal") < 120_000
        texts = [(await small.entities.get(f"note:n{i}")).properties["text"] for i in range(13)]
        assert texts == [f"edit {i}" + "y" * 20000 for i in range(12)] + ["z" * 10000]
asyncio.run(main())
""",
    )
    assert done.returncode == 0, done.stderr


@pytest.mark.parametrize("closes", [True, False])
def test_a_raw_checkpoint_that_runs_out_of_memory_keeps_every_document(tmp_path, closes):
    done = child(
        tmp_path,
        f"closes = {closes}"
        + """
async def main():
    await store.close()
    async with SelfGraph(KuzuStore(path, max_db_size=1 << 32)) as big:
        for a in range(0, 1000, 250):
            notes = [{"type": "Note", "name": f"n{i}", "properties": {"text": "z" * 10000}} for i in range(a, a + 250)]
            await big.insert.facts({"entities": notes})
    async with SelfGraph(KuzuStore(path, max_db_size=1 << 32, buffer_pool_size=40 << 20)) as small:
        for i in range(4):
            await small.entities.update(f"note:n{i}", properties={"text": f"edit {i}" + "y" * 500})
        try:
            await small.run_cypher("CHECKPOINT")
        except Exception as exc:
            print("buffer pool is full" in str(exc))
        if not closes:
            await small.entities.get("note:n0")
            print(os.path.exists(path + ".wal") and os.path.getsize(path + ".wal") > 0)
    async with SelfGraph(KuzuStore(path, max_db_size=1 << 32)) as after:
        texts = [(await after.entities.get(f"note:n{i}")).properties["text"] for i in range(1000)]
        print(texts == [f"edit {i}" + "y" * 500 for i in range(4)] + ["z" * 10000] * 996)
asyncio.run(main())
""",
    )
    assert done.returncode == 0, done.stderr
    assert done.stdout == ("True\nTrue\n" if closes else "True\nFalse\nTrue\n")


@pytest.mark.skipif(sys.platform == "win32", reason="SIGKILL is POSIX's")
def test_a_kill_after_a_save_keeps_every_committed_write(tmp_path):
    done = child(
        tmp_path,
        """
async def main():
    await people()
    await fill("a", 7)
    print(saves() >= 2, os.path.getsize(path + ".wal") > 0, flush=True)
    os.kill(os.getpid(), signal.SIGKILL)
asyncio.run(main())
""",
    )
    assert (done.returncode, done.stdout) == (-signal.SIGKILL, "True True\n"), done.stderr

    async def check():
        graph = SelfGraph(KuzuStore(str(tmp_path / "g.kuzu"), max_db_size=1 << 32, checkpoint_threshold=1000))
        opened = graph.store._db
        assert (await graph.readiness()).counts["entities"] == 10
        assert graph.store._db is not opened, "a log left over the limit is saved first"
        assert [r.to_entity for r in (await graph.relations.list()).items] == ["person:bob"]
        await graph.close()

    asyncio.run(check())


def test_a_store_on_the_same_path_follows_a_save_and_writers_keep_all_data(tmp_path):
    async def check():
        first, second = (SelfGraph(KuzuStore(str(tmp_path / "g.kuzu"), **SMALL)) for _ in range(2))
        await second.entities.create("Ann", "Person")
        before = first.store._db
        await write(first, "a")
        assert before.is_closed and first.store._db is second.store._db
        assert (await second.entities.get("person:ann")).name == "Ann"
        names = [f"{tag}{i}" for tag in "bc" for i in range(20)]
        await asyncio.gather(
            *(
                (first if name[0] == "b" else second).entities.create(name, "Note", properties={"text": "z" * 20000})
                for name in names
            )
        )
        for graph in (first, second):
            held = {e.name for e in (await graph.entities.list(limit=100)).items}
            assert held == {"Ann", *names, *(f"a{i}" for i in range(4))}
        await first.close()
        assert (await second.entities.get("person:ann")).name == "Ann"
        await second.close()

    asyncio.run(check())


def test_a_pinned_read_and_a_raw_transaction_postpone_the_save(tmp_path):
    async def check():
        path = str(tmp_path / "g.kuzu")
        reader, writer = (SelfGraph(KuzuStore(path, **SMALL)) for _ in range(2))
        await writer.entities.create("Ann", "Person")
        paused, resume = asyncio.Event(), asyncio.Event()
        execute = reader.store._execute

        async def gated(*args, **kwargs):
            result = await execute(*args, **kwargs)
            if not paused.is_set() and reader.store._leases:
                paused.set()
                await resume.wait()
            return result

        reader.store._execute = gated
        walk = asyncio.create_task(reader.neighbors("person:ann"))
        await paused.wait()
        opened, conn = writer.store._db, reader.store._conn
        await write(writer, "a")
        assert writer.store._db is opened and reader.store._conn is conn
        resume.set()
        assert (await walk).start.id == "person:ann"
        assert reader.store._conn is conn
        await write(writer, "b", 1)
        assert writer.store._db is not opened

        opened = writer.store._db
        await reader.run_cypher("BEGIN TRANSACTION")
        for i in range(4):
            await reader.run_cypher("CREATE (:N {pk: $pk, doc: $doc})", {"pk": f"raw{i}", "doc": "z" * 60000})
        await reader.run_cypher("COMMIT")
        assert writer.store._db is opened
        await write(writer, "c", 1)
        assert writer.store._db is not opened
        count = await writer.run_cypher("MATCH (n:N) WHERE n.pk STARTS WITH 'raw' RETURN count(*) AS n")
        assert count.rows == [{"n": 4}]
        await reader.close()
        await writer.close()

    asyncio.run(check())


def test_a_nested_write_on_another_store_does_not_let_a_save_split_the_outer_write(tmp_path):
    async def check():
        outer, inner = (SelfGraph(KuzuStore(str(tmp_path / "g.kuzu"), **SMALL)) for _ in range(2))
        await inner.entities.create("Ann", "Person")
        async with outer.store.transaction():
            await outer.entities.create("Bob", "Person")
            opened = outer.store._db
            await write(outer, "a")
            async with inner.store.transaction():
                pass
            await write(outer, "b")
            assert outer.store._db is opened
        await write(outer, "c", 1)
        assert outer.store._db is not opened
        assert (await inner.readiness()).counts["entities"] == 11
        await outer.close()
        await inner.close()

    asyncio.run(check())


def test_a_statement_that_outlives_its_write_does_not_stop_later_saves(tmp_path):
    async def check():
        graph = SelfGraph(KuzuStore(str(tmp_path / "g.kuzu"), **SMALL))
        ended = asyncio.Event()

        async def late():
            await ended.wait()
            await graph.readiness()

        async with graph.store.transaction():
            await graph.entities.create("Ann", "Person")
            task = asyncio.create_task(late())
        ended.set()
        await task
        opened = graph.store._db
        await write(graph, "a")
        await write(graph, "b", 1)
        assert graph.store._db is not opened
        await graph.close()

    asyncio.run(check())


def test_a_file_taken_during_a_save_fails_one_call_and_recovers(tmp_path, monkeypatch):
    async def check():
        path = str(tmp_path / "g.kuzu")
        graph = SelfGraph(KuzuStore(path, **SMALL))
        await graph.initialize()
        saver = engine._SAVERS[path]
        reopen, tries = saver.reopen, []

        def taken():
            tries.append(1)
            if len(tries) < 3:
                raise engine._locked_error(f"could not open Kuzu database {path!r}", "Kuzu")
            return reopen()

        saver.reopen = taken
        await write(graph, "a")
        assert len(tries) == 3, "a short lock is waited out"

        tries.clear()
        monkeypatch.setattr(engine, "_REOPEN_WAIT", -1.0)
        done = 0
        with pytest.raises(StoreError, match="another process") as failed:
            for i in range(9):
                await graph.entities.create(f"b{i}", "Note", properties={"text": "z" * 60000})
                done += 1
        assert failed.value.code == "store_locked"
        other = SelfGraph(KuzuStore(path, **SMALL))
        with pytest.raises(StoreError, match="another process"):
            await other.entities.list()
        assert (await other.readiness()).counts["entities"] == 4 + done
        await write(graph, "c", 1)
        assert (await graph.readiness()).counts["entities"] == 5 + done
        await graph.close()
        await other.close()

    asyncio.run(check())


def test_an_explicit_threshold_and_auto_checkpoint_are_honored(tmp_path):
    async def check(name, saved, **options):
        path = str(tmp_path / name)
        graph = SelfGraph(KuzuStore(path, max_db_size=1 << 32, checkpoint_threshold=100_000, **options))
        opened = graph.store._db
        assert opened.auto_checkpoint is False
        await write(graph, "a")
        assert (graph.store._db is not opened) is saved
        same = KuzuStore(path, **options)
        await same.close()
        await graph.close()

    asyncio.run(check("unset", True))
    asyncio.run(check("on", True, auto_checkpoint=True))
    asyncio.run(check("off", False, auto_checkpoint=False))
