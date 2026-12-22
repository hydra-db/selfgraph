import asyncio
import importlib.util
import os
import signal
import subprocess
import sys
import textwrap
import threading
import types
from pathlib import Path

import pytest
from helpers import run

import selfgraph
from selfgraph import FalkorDBStore, Neo4jStore, SelfGraph, SQLiteStore, StoreError, ValidationError
from selfgraph.stores.kuzu import KuzuStore

needs_fork = pytest.mark.skipif(not hasattr(os, "fork"), reason="needs os.fork")
needs_mcp = pytest.mark.skipif(importlib.util.find_spec("mcp") is None, reason="mcp is not installed")
needs_kuzu = pytest.mark.skipif(importlib.util.find_spec("kuzu") is None, reason="kuzu is not installed")
ANN = {"entities": [{"name": "Ann", "type": "Person"}]}


BOB = {"entities": [{"name": "Bob", "type": "Person"}]}


def _env(tmp_path: Path) -> dict[str, str]:
    """The environment for a child Python that imports this checkout's selfgraph.

    @param tmp_path (Path): the test's folder, used as HOME.
    @return (dict[str, str]): the environment.
    """
    src = str(Path(selfgraph.__file__).parents[1])
    return {**os.environ, "HOME": str(tmp_path), "PYTHONPATH": os.pathsep.join([src, os.environ.get("PYTHONPATH", "")])}


def _in_child(work) -> int:
    """Fork, run work in the child under a 15 second alarm, and return the child's exit status.

    @param work (Callable[[], Awaitable[None]]): the coroutine function the child runs.
    @return (int): the raw wait status.
    """
    pid = os.fork()
    if pid == 0:
        signal.alarm(15)
        try:
            asyncio.run(work())
        except BaseException:  # noqa: BLE001
            os._exit(1)
        os._exit(0)
    return os.waitpid(pid, 0)[1]


@needs_fork
def test_sqlite_graph_opened_before_fork_reads_and_writes_in_the_child(tmp_path):
    graph = SelfGraph(SQLiteStore(str(tmp_path / "g.sqlite")))
    asyncio.new_event_loop().run_until_complete(graph.insert.facts(ANN))

    async def child():
        assert len((await graph.entities.list()).items) == 1
        await graph.insert.facts(BOB)
        await graph.close()

    assert _in_child(child) == 0
    assert len(run(graph.entities.list()).items) == 2
    run(graph.close())


@needs_fork
@needs_kuzu
def test_kuzu_graph_opened_before_fork_fails_fast_in_the_child(tmp_path):
    graph = SelfGraph(KuzuStore(str(tmp_path / "g.kuzu"), buffer_pool_size=128 << 20))
    asyncio.new_event_loop().run_until_complete(graph.insert.facts(ANN))

    async def child():
        with pytest.raises(StoreError) as raised:
            await graph.entities.list()
        assert raised.value.code == "store_locked"
        assert "os.fork()" in str(raised.value)
        await graph.close()

    assert _in_child(child) == 0
    assert len(run(graph.entities.list()).items) == 1
    run(graph.close())


def test_one_sqlite_graph_serves_threads_that_each_run_their_own_loop(tmp_path):
    graph = SelfGraph(SQLiteStore(str(tmp_path / "t.sqlite")))
    results: list[str] = []

    def work(i: int) -> None:
        async def go():
            for j in range(5):
                await graph.insert.facts({"entities": [{"name": f"P{i}x{j}", "type": "Person"}]})
                await graph.entities.list()

        try:
            asyncio.run(go())
            results.append("ok")
        except Exception as exc:  # noqa: BLE001
            results.append(repr(exc))

    threads = [threading.Thread(target=work, args=(i,), daemon=True) for i in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(30)
    assert results == ["ok"] * 4
    assert run(graph.entities.list(limit=100)).items.__len__() == 20
    run(graph.close())


@pytest.mark.parametrize("close", ["g.close", "lambda: asyncio.run(a.close())"])
def test_closing_a_sqlite_graph_from_atexit_is_clean(tmp_path, close):
    script = textwrap.dedent(
        f"""
        import asyncio, atexit
        from selfgraph import SelfGraph, SyncSelfGraph, SQLiteStore
        g = SyncSelfGraph(SQLiteStore({str(tmp_path / "s.sqlite")!r}))
        g.insert.facts({ANN!r})
        a = SelfGraph(SQLiteStore({str(tmp_path / "a.sqlite")!r}))
        asyncio.run(a.insert.facts({ANN!r}))
        atexit.register({close})
        """
    )
    done = subprocess.run(
        [sys.executable, "-c", script], env=_env(tmp_path), capture_output=True, text=True, timeout=60
    )
    assert done.returncode == 0, done.stderr
    assert "Exception ignored" not in done.stderr, done.stderr


@needs_mcp
def test_stdio_mcp_server_exits_on_sigint(tmp_path):
    proc = subprocess.Popen(
        [sys.executable, "-m", "selfgraph", "--store", "sqlite", "--uri", str(tmp_path / "m.sqlite"), "mcp"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        env=_env(tmp_path),
    )
    try:
        assert proc.stdin is not None and proc.stdout is not None
        proc.stdin.write(
            b'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18",'
            b'"capabilities":{},"clientInfo":{"name":"t","version":"1"}}}\n'
        )
        proc.stdin.flush()
        assert b'"id":1' in proc.stdout.readline()
        proc.stdin.write(
            b'{"jsonrpc":"2.0","method":"notifications/initialized"}\n'
            b'{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"find_entities","arguments":{"name":"x"}}}\n'
        )
        proc.stdin.flush()
        assert b'"id":2' in proc.stdout.readline()
        proc.send_signal(signal.SIGINT)
        assert proc.wait(10) == 130
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


async def _never(*args, **kwargs):
    await asyncio.Event().wait()


class _StalledSession:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc_info):
        return None

    run = staticmethod(_never)
    begin_transaction = staticmethod(_never)


class _StalledGraph:
    query = ro_query = staticmethod(_never)


async def _takes_the_lock_then_stalls(*args):
    return True if args[0] == "SET" else await _never()


class _StalledFalkorDB:
    def __init__(self, **kwargs):
        self.connection = types.SimpleNamespace(execute_command=_takes_the_lock_then_stalls)

    def select_graph(self, name):
        return _StalledGraph()


def test_calls_to_a_stalled_bolt_or_falkordb_server_fail_after_the_read_timeout(monkeypatch):
    bolt = Neo4jStore("bolt://127.0.0.1:1", read_timeout=0.25)
    run(bolt._driver.close())
    bolt._driver = types.SimpleNamespace(session=lambda **kwargs: _StalledSession(), close=_never)
    module = types.ModuleType("falkordb.asyncio")
    module.FalkorDB = _StalledFalkorDB
    monkeypatch.setitem(sys.modules, "falkordb", types.ModuleType("falkordb"))
    monkeypatch.setitem(sys.modules, "falkordb.asyncio", module)
    falkor = FalkorDBStore("127.0.0.1", 1, read_timeout=0.25)
    for store, server in ((bolt, "bolt://127.0.0.1:1"), (falkor, "127.0.0.1:1")):
        for call, seconds in ((store.run_cypher("RETURN 1"), 0.25), (store.run_cypher("RETURN 1", timeout=1), 1.25)):
            with pytest.raises(StoreError) as raised:
                run(asyncio.wait_for(call, 10))
            assert raised.value.code == "store_unreachable"
            assert str(raised.value).startswith(f"the server at {server} sent no reply within {seconds!r} seconds")
    with pytest.raises(StoreError) as raised:
        run(asyncio.wait_for(SelfGraph(bolt).insert.facts(ANN), 10))
    assert raised.value.code == "store_unreachable"

    async def write():
        async with falkor.transaction() as tx:
            await tx.run_cypher("CREATE (:X)")

    with pytest.raises(StoreError) as raised:
        run(asyncio.wait_for(write(), 10))
    assert raised.value.code == "store_unreachable"
    for bad in (0, -1, "30", True):
        with pytest.raises(ValidationError) as invalid:
            FalkorDBStore("127.0.0.1", 1, read_timeout=bad)
        assert invalid.value.field == "read_timeout"
