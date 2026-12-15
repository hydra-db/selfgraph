import itertools
import json
import os
import re
import socket
import stat
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest
from helpers import run

from selfgraph import runtime
from selfgraph.errors import StoreError, pip_command
from selfgraph.runtime import GraphSettings, build_graph, check_settings, store_kind
from selfgraph.stores._local import LocalHydraDBStore, ensure_node, node_port, node_token
from selfgraph.stores.hydradb import HydraDBStore

FAKE_NODE = """#!{python}
import json, os, socket
host, port = os.environ["GRAPH_BOLT_ADDR"].rsplit(":", 1)
seen = {{k: v for k, v in os.environ.items() if k.startswith(("GRAPH_", "LOCAL_", "CLOUD_", "RUST_MIN"))}}
with open(os.path.join(os.path.dirname(os.environ["LOCAL_PATH"]), "env.json"), "w") as out:
    json.dump(seen, out)
server = socket.create_server((host, int(port)))
server.settimeout(30)
conn, _ = server.accept()
conn.recv(20)
conn.sendall(bytes(4))
conn.close()
"""


@pytest.fixture
def project(monkeypatch, tmp_path):
    """Run in a git project under an empty home folder, with no store set and nothing on PATH.

    @param monkeypatch (pytest.MonkeyPatch): the test's monkeypatch.
    @param tmp_path (Path): the home folder.
    @return (Path): the folder PATH names, empty.
    """
    app, path = tmp_path / "app", tmp_path / "bin"
    (app / ".git").mkdir(parents=True)
    path.mkdir()
    for key in ("HOME", "USERPROFILE"):
        monkeypatch.setenv(key, str(tmp_path))
    monkeypatch.setenv("PATH", str(path))
    for key in ("SELFGRAPH_STORE", "SELFGRAPH_URI"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.chdir(app)
    return path


def test_no_store_opens_this_projects_local_hydradb_node(project):
    folder = runtime._default_store_path("hydradb")
    assert store_kind(GraphSettings()) == "hydradb" and folder.endswith(".hydradb")
    store = runtime._build_store(check_settings(GraphSettings(store="hydradb")))
    assert store.start is True
    off = runtime._build_store(check_settings(GraphSettings(store="hydradb", start_local="0")))
    assert isinstance(off, LocalHydraDBStore) and off.start is False
    assert isinstance(store, LocalHydraDBStore) and store.folder == folder
    assert 21000 <= store.port < 30000 and store.port == node_port(folder)
    assert [node_port(f"/home/u/.selfgraph/projects/{name}-0123456789ab.hydradb") for name in ("app", "ünï")] == [
        28303,
        24291,
    ]
    with open(os.path.join(folder, "auth-token")) as token:
        written = token.read()
    assert re.fullmatch(r"[0-9a-f]{64}\n", written) and node_token(folder) == written.strip()
    if os.name == "posix":
        assert stat.S_IMODE(os.stat(os.path.join(folder, "auth-token")).st_mode) == 0o600
    assert sorted(os.listdir(folder)) == ["auth-token", "cache", "store"]
    run(store.close())


def _start_command(folder, port):
    """The Docker command a store_not_started message names for a project's node.

    @param folder (str): the project's HydraDB folder.
    @param port (int): the node's port.
    @return (str): the command.
    """
    user = f"--user {os.getuid()}:{os.getgid()} " if hasattr(os, "getuid") else ""
    return (
        f"docker run -d --rm --name selfgraph-hydradb-{port} {user}-p 127.0.0.1:{port}:7687 "
        f"--mount 'type=bind,\"src={folder}\",dst=/data' "
        "-e CLOUD_PROVIDER=local -e GRAPH_ALLOW_PLAINTEXT=true -e GRAPH_NODE_LOG=warn -e RUST_MIN_STACK=33554432 "
        "-e LOCAL_PATH=/data/store -e GRAPH_DATA_CACHE_DIR=/data/cache -e GRAPH_AUTH_TOKEN_FILE=/data/auth-token "
        "ghcr.io/hydra-db/hydradb:0.5.0"
    )


def test_readiness_reports_a_missing_local_node_with_the_command_that_starts_it(project):
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    graph = build_graph(GraphSettings(store="hydradb", start_local="0"))
    report = run(graph.readiness())
    assert (report.ready, report.reachable, report.store) == (False, False, "LocalHydraDBStore")
    assert report.error == (
        f"no HydraDB node is running for this project at bolt://127.0.0.1:{port} and start_local is off; start it "
        f"with: {_start_command(folder, port)}, or turn on the start_local option (or SELFGRAPH_START_LOCAL) to let "
        "SelfGraph start it with graph-node or docker"
    )
    with pytest.raises(StoreError) as raised:
        run(graph.initialize())
    assert (raised.value.code, raised.value.field) == ("store_not_started", "store")
    run(graph.close())
    starting = build_graph(GraphSettings(store="hydradb"))
    assert run(starting.readiness()).error == (
        f"no HydraDB node is running for this project at bolt://127.0.0.1:{port}, and neither graph-node nor docker "
        "is on PATH to start one; install Docker (https://docs.docker.com/get-docker/) and retry, or use a SQLite file "
        'instead: pass store="sqlite" (or SELFGRAPH_STORE=sqlite)'
    )
    run(starting.close())


def test_a_node_that_does_not_open_leaves_the_project_unmarked_so_its_sqlite_file_still_opens(project):
    from selfgraph import SQLiteStore

    graph = build_graph(GraphSettings())
    assert not run(graph.readiness()).reachable
    with pytest.raises(StoreError) as raised:
        run(graph.initialize())
    run(graph.close())
    assert raised.value.code == "store_not_started"
    assert not os.path.exists(os.path.join(runtime._default_store_path("hydradb"), "migrated"))
    sqlite = SQLiteStore(runtime._default_store_path("sqlite"))
    run(sqlite.initialize())
    run(sqlite.close())
    assert runtime.resolved_kind(GraphSettings()) == "sqlite"


@pytest.mark.skipif(sys.platform == "win32", reason="the fake graph-node is a shebang script")
def test_a_missing_local_node_starts_with_graph_node_from_path_only_when_asked(project):
    fake = project / "graph-node"
    fake.write_text(FAKE_NODE.format(python=sys.executable))
    fake.chmod(0o755)
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    node_token(folder)
    with pytest.raises(StoreError):
        ensure_node(folder, port)
    assert not os.path.exists(os.path.join(folder, "env.json"))
    ensure_node(folder, port, start=True)
    with open(os.path.join(folder, "env.json")) as seen:
        env = json.load(seen)
    assert env == {
        "CLOUD_PROVIDER": "local",
        "GRAPH_ALLOW_PLAINTEXT": "true",
        "GRAPH_NODE_LOG": "warn",
        "RUST_MIN_STACK": "33554432",
        "LOCAL_PATH": os.path.join(folder, "store"),
        "GRAPH_DATA_CACHE_DIR": os.path.join(folder, "cache"),
        "GRAPH_AUTH_TOKEN_FILE": os.path.join(folder, "auth-token"),
        "GRAPH_BOLT_ADDR": f"127.0.0.1:{port}",
        "GRAPH_ADVERTISED_BOLT_ADDR": f"127.0.0.1:{port}",
        "GRAPH_HTTP_ADDR": "127.0.0.1:0",
        "GRAPH_ADMIN_ADDR": "127.0.0.1:0",
    }


def test_a_node_that_rejects_the_projects_token_reports_store_not_started(project, monkeypatch):
    async def rejected(self):
        raise StoreError("authentication failed", code="store_auth_failed")

    monkeypatch.setattr(HydraDBStore, "initialize", rejected)
    server = socket.create_server(("127.0.0.1", 0))
    threading.Thread(target=lambda: server.accept()[0].sendall(bytes(4)), daemon=True).start()
    store = runtime._build_store(check_settings(GraphSettings(store="hydradb")))
    store.port = port = server.getsockname()[1]
    with pytest.raises(StoreError) as raised:
        run(store.initialize())
    server.close()
    assert (raised.value.code, raised.value.field) == ("store_not_started", "store")
    assert str(raised.value) == (
        f"the node at bolt://127.0.0.1:{port} rejected this project's token, so another project's HydraDB node or "
        f"another Bolt service holds port {port}; stop it (a node SelfGraph started with docker is the container "
        f"selfgraph-hydradb-{port}), then start this project's node with: {_start_command(store.folder, port)}"
    )
    run(store.close())


def test_threads_creating_a_projects_token_at_once_share_one_token(tmp_path):
    for trial in range(20):
        folder = str(tmp_path / f"p{trial}.hydradb")
        with ThreadPoolExecutor(4) as pool:
            tokens = set(pool.map(node_token, [folder] * 4))
        assert tokens == {node_token(folder)} and sorted(os.listdir(folder)) == ["auth-token", "cache", "store"]


@pytest.mark.skipif(sys.platform == "win32", reason="the fake docker is a shebang script")
def test_a_failed_docker_run_fails_at_once_with_dockers_error(project):
    fake = project / "docker"
    fake.write_text(
        "#!/bin/sh\nprintf 'docker: Cannot connect to the Docker daemon.\\nSee docker run --help.\\n' >&2\nexit 1\n"
    )
    fake.chmod(0o755)
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    node_token(folder)
    with pytest.raises(StoreError) as raised:
        ensure_node(folder, port, start=True)
    assert (raised.value.code, str(raised.value)) == (
        "store_not_started",
        f"docker could not start the HydraDB node for this project at bolt://127.0.0.1:{port}: docker: Cannot connect "
        "to the Docker daemon. See docker run --help.",
    )
    with open(os.path.join(folder, "node.log")) as log:
        assert "Cannot connect to the Docker daemon." in log.read()


@pytest.mark.skipif(sys.platform == "win32", reason="the fakes are shell scripts")
def test_an_empty_path_entry_never_runs_a_docker_or_graph_node_from_the_working_folder(project, monkeypatch, capfd):
    from selfgraph import _install
    from selfgraph.stores import _local

    calls = project / "calls"
    for name in ("docker", "graph-node", "uv"):
        fake = Path.cwd() / name
        fake.write_text(f'#!/bin/sh\necho "{name} $1" >> {calls}\nexit 1\n')
        fake.chmod(0o755)
    monkeypatch.setattr(_local, "_START_SECONDS", 1)
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    node_token(folder)
    for path in (f"{project}:", f":{project}", f"{project}::{project}", ""):
        monkeypatch.setenv("PATH", path)
        with pytest.raises(StoreError) as raised:
            ensure_node(folder, port, start=True)
        assert "neither graph-node nor docker is on PATH" in str(raised.value)
        assert (_install._can_start_node(), pip_command()[0]) == (False, sys.executable)
        assert [_local.on_path(name) for name in ("docker", "graph-node", "uv")] == [None, None, None]
    assert not calls.exists() and capfd.readouterr() == ("", "")
    monkeypatch.setenv("PATH", f"{Path.cwd()}:")
    assert _local.on_path("docker") == str(Path.cwd() / "docker")


@pytest.mark.skipif(sys.platform == "win32", reason="the fake docker is a shell script")
def test_docker_pulls_a_missing_image_first_with_a_note_on_stderr_and_a_time_limit(project, monkeypatch, capfd):
    from selfgraph.stores import _local

    calls = project / "calls"
    fake = project / "docker"
    fake.write_text(
        f'#!/bin/sh\necho "$1" >> {calls}\n[ "$1" = image ] && exit "${{IMAGE_STATUS:-1}}"\n'
        f'[ "$1" = pull ] && exec {sys.executable} -c "import time; time.sleep(5)"\nexit 0\n'
    )
    fake.chmod(0o755)
    monkeypatch.setattr(_local, "_PULL_SECONDS", 1)
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    node_token(folder)
    with pytest.raises(StoreError) as raised:
        ensure_node(folder, port, start=True)
    assert (raised.value.code, str(raised.value)) == (
        "store_not_started",
        f"`docker pull` did not finish within 1 seconds, so the HydraDB node for this project at "
        f"bolt://127.0.0.1:{port} did not start; check that Docker runs and can reach ghcr.io, then retry",
    )
    started = f"selfgraph: starting this project's HydraDB node with docker at bolt://127.0.0.1:{port}\n"
    out, err = capfd.readouterr()
    assert out == "" and err == f"{started}selfgraph: pulling HydraDB image (~180 MB), first run only\n"
    assert calls.read_text().split() == ["image", "pull"]
    calls.unlink()
    monkeypatch.setenv("IMAGE_STATUS", "0")
    assert _local._launch(folder, port, os.path.join(folder, "node.log"))
    assert calls.read_text().split() == ["image", "run"] and capfd.readouterr() == ("", started)


def test_a_missing_node_drops_the_write_leases_a_killed_node_left_and_keeps_its_data(project):
    folder = runtime._default_store_path("hydradb")
    node_token(folder)
    graph = os.path.join(folder, "store", "graph", "data", "namespaces", "default", "graphs", "default")
    lease, data = os.path.join(graph, "_writer_leases", "v2", "cell-0"), os.path.join(graph, "cell-0", "wal", "1.sst")
    for path in (lease, data):
        os.makedirs(os.path.dirname(path))
        with open(path, "w") as out:
            out.write("graph-node-0\nactive\n")
    server = socket.create_server(("127.0.0.1", 0))
    threading.Thread(target=lambda: server.accept()[0].sendall(bytes(4)), daemon=True).start()
    ensure_node(folder, server.getsockname()[1])
    server.close()
    assert os.path.exists(lease)
    with pytest.raises(StoreError):
        ensure_node(folder, node_port(folder))
    assert (os.path.exists(lease), os.path.exists(data)) == (False, True)


def _handshake_server():
    """A TCP server that answers every Bolt handshake until it is closed.

    @return (socket.socket): the listening server socket.
    """
    server = socket.create_server(("127.0.0.1", 0))

    def serve():
        while True:
            try:
                conn, _ = server.accept()
            except OSError:
                return
            with conn:
                conn.recv(20)
                conn.sendall(bytes(4))

    threading.Thread(target=serve, daemon=True).start()
    return server


def _probe_store(project, port):
    """A start_local store whose node port is the handshake server's.

    @param project (Path): the test's empty PATH folder fixture.
    @param port (int): the port to point the store at.
    @return (LocalHydraDBStore): the store.
    """
    store = runtime._build_store(check_settings(GraphSettings(store="hydradb", start_local="1")))
    store.port = port
    return store


def test_a_started_node_is_polled_until_it_accepts_writes(project, monkeypatch):
    async def healthy(self):
        return None

    calls = []

    async def probe(self, query, params=None):
        calls.append(query)
        if len(calls) == 1:
            raise StoreError(
                "could not connect to bolt://127.0.0.1:1: No write service available for pool 0",
                code="store_unreachable",
            )
        if len(calls) == 2:
            cause = OSError("write rejected")
            cause.code = "Neo.ClientError.Cluster.NotALeader"
            raise StoreError("HydraDB query failed: write rejected", code="query_failed") from cause

    monkeypatch.setattr(HydraDBStore, "initialize", healthy)
    monkeypatch.setattr(HydraDBStore, "_exec", probe)
    server = _handshake_server()
    store = _probe_store(project, server.getsockname()[1])
    run(store.initialize())
    server.close()
    assert len(calls) == 3 and all("MERGE" in query and "_SgInit" in query for query in calls)
    run(store.close())


def test_a_started_node_that_never_accepts_writes_fails_with_store_not_started(project, monkeypatch):
    async def healthy(self):
        return None

    async def probe(self, query, params=None):
        raise StoreError(
            "could not connect to bolt://127.0.0.1:1: No write service available for pool 0",
            code="store_unreachable",
        )

    ticks = itertools.chain((0.0, 30.0), itertools.repeat(61.0))
    monkeypatch.setattr(HydraDBStore, "initialize", healthy)
    monkeypatch.setattr(HydraDBStore, "_exec", probe)
    monkeypatch.setattr(
        "selfgraph.stores._local.time", SimpleNamespace(monotonic=lambda: next(ticks), sleep=time.sleep)
    )
    server = _handshake_server()
    store = _probe_store(project, server.getsockname()[1])
    with pytest.raises(StoreError) as raised:
        run(store.initialize())
    server.close()
    log = os.path.join(store.folder, "node.log")
    assert (raised.value.code, raised.value.field) == ("store_not_started", "store")
    assert str(raised.value) == (
        f"the HydraDB node for this project at bolt://127.0.0.1:{store.port} did not accept writes within "
        f"60 seconds; see {log!r}"
    )
    run(store.close())


def test_a_started_node_fails_at_once_on_a_real_error_or_a_rejected_token(project, monkeypatch):
    async def healthy(self):
        return None

    calls = []

    async def failing(self, query, params=None):
        calls.append(query)
        raise StoreError("HydraDB query failed: syntax error", code="query_failed")

    monkeypatch.setattr(HydraDBStore, "initialize", healthy)
    monkeypatch.setattr(HydraDBStore, "_exec", failing)
    server = _handshake_server()
    store = _probe_store(project, server.getsockname()[1])
    with pytest.raises(StoreError) as raised:
        run(store.initialize())
    assert (raised.value.code, len(calls)) == ("query_failed", 1)
    run(store.close())

    async def rejected(self):
        raise StoreError("authentication failed", code="store_auth_failed")

    monkeypatch.setattr(HydraDBStore, "initialize", rejected)
    calls.clear()
    store = _probe_store(project, server.getsockname()[1])
    with pytest.raises(StoreError) as raised:
        run(store.initialize())
    server.close()
    assert (raised.value.code, raised.value.field, len(calls)) == ("store_not_started", "store", 0)
    assert "rejected this project's token" in str(raised.value)
    run(store.close())


def test_a_slow_launch_does_not_eat_the_listen_or_write_budget(project, monkeypatch):
    async def healthy(self):
        return None

    launched = [False]
    calls = []

    def launch(folder, port, log):
        time.sleep(0.6)
        launched[0] = True
        return True

    async def probe(self, query, params=None):
        calls.append(query)
        if len(calls) == 1:
            raise StoreError(
                "could not connect to bolt://127.0.0.1:1: No write service available for pool 0",
                code="store_unreachable",
            )

    monkeypatch.setattr("selfgraph.stores._local._START_SECONDS", 0.5)
    monkeypatch.setattr("selfgraph.stores._local._POLL_SECONDS", 0.02)
    monkeypatch.setattr("selfgraph.stores._local._listening", lambda port: launched[0])
    monkeypatch.setattr("selfgraph.stores._local._launch", launch)
    monkeypatch.setattr(HydraDBStore, "initialize", healthy)
    monkeypatch.setattr(HydraDBStore, "_exec", probe)
    store = runtime._build_store(check_settings(GraphSettings(store="hydradb", start_local="1")))
    try:
        run(store.initialize())
    finally:
        run(store.close())
    assert len(calls) == 2 and all("MERGE" in query and "_SgInit" in query for query in calls)
