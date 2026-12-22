import json
import os
import sys
from collections import Counter

import pytest

_ROOT = os.path.dirname(__file__)
for _path in (os.path.join(_ROOT, "src"), os.path.join(_ROOT, "tests")):
    if _path not in sys.path:
        sys.path.insert(0, _path)

if worker := os.environ.get("PYTEST_XDIST_WORKER"):
    os.environ["KUZU_PATH"] = f"{os.environ.get('KUZU_PATH') or '/tmp/selfgraph_kuzu_test'}-{worker}"
    os.environ["SQLITE_PATH"] = f"{os.environ.get('SQLITE_PATH') or '/tmp/selfgraph_sqlite_test.db'}-{worker}"

from helpers import (  # noqa: E402
    CYPHER_URI,
    FALKOR_HOST,
    FALKOR_PORT,
    HYDRADB_TOKEN,
    HYDRADB_URI,
    KUZU,
    KUZU_PATH,
    NEO4J_URI,
    SQLITE_PATH,
    TEST_STORE,
    EmbeddedStore,
    neo4j_auth,
)

_LABELS = (
    "Entity",
    "Profile",
    "DecisionTrace",
    "DecisionStep",
    "Source",
    "SourceVersion",
    "Chunk",
    "Evidence",
    "EntityMerge",
    "EntityMergeEntry",
    "_SgEntityKey",
)
_HYDRADB_DELETE_BATCH = 1024
_UNTIMED = 0.05
with open(os.path.join(_ROOT, "tests", "durations.json"), encoding="utf-8") as _file:
    DURATIONS = json.load(_file)
with open(os.path.join(_ROOT, "tests", "no_store_files.txt"), encoding="utf-8") as _file:
    NO_STORE_FILES = frozenset(_file.read().split())


def _wipe_bolt(uri, auth, database=None):
    from neo4j import GraphDatabase

    driver = GraphDatabase.driver(uri, auth=auth)
    try:
        with driver.session(database=database) as session:
            if TEST_STORE != "hydradb":
                session.run("MATCH (n) DETACH DELETE n")
                return
            for label in _LABELS:
                ids = [r["id"] for r in session.run(f"MATCH (n:{label}) RETURN n.id AS id")]
                for start in range(0, len(ids), _HYDRADB_DELETE_BATCH):
                    batch = ids[start : start + _HYDRADB_DELETE_BATCH]
                    session.run("MATCH (n) WHERE n.id IN $ids DETACH DELETE n", ids=batch)
    finally:
        driver.close()


def _wipe_kuzu():
    from selfgraph.stores.kuzu import _SCHEMA

    store = EmbeddedStore(KUZU_PATH)
    for stmt in _SCHEMA:
        try:
            store._conn.execute(stmt)
        except Exception:
            pass
    store._conn.execute("MATCH (n:N) DETACH DELETE n")


def _wipe_sqlite():
    import sqlite3

    conn = sqlite3.connect(SQLITE_PATH)
    for table in ("edges", "nodes"):
        conn.execute(f"DROP TABLE IF EXISTS {table}")
    conn.commit()
    conn.close()


def _wipe_falkordb():
    from falkordb import FalkorDB

    db = FalkorDB(host=FALKOR_HOST, port=FALKOR_PORT)
    for name in ("selfgraph_test", "selfgraph"):
        try:
            db.select_graph(name).delete()
        except Exception:
            pass


@pytest.fixture(autouse=True)
def _wipe_store(request):
    if request.node.nodeid.split("::")[0] in NO_STORE_FILES:
        yield
        return
    if KUZU:
        _wipe_kuzu()
    elif TEST_STORE == "sqlite":
        _wipe_sqlite()
    elif TEST_STORE == "falkordb":
        _wipe_falkordb()
    elif TEST_STORE == "hydradb":
        _wipe_bolt(HYDRADB_URI, ("neo4j", HYDRADB_TOKEN), database="default")
    elif TEST_STORE in ("cypher", "memgraph"):
        _wipe_bolt(CYPHER_URI, neo4j_auth())
    else:
        _wipe_bolt(NEO4J_URI, neo4j_auth())
    yield


def pytest_addoption(parser):
    """Register disjoint test shards and the filter for jobs with isolated backend services."""
    parser.addoption("--test-shard", metavar="INDEX/TOTAL")
    parser.addoption("--store-tests-only", action="store_true", help="deselect the files no backend changes")


def _seconds(items):
    """Estimate each test's duration: a store's own per-file times split evenly over the file's tests, else the recorded per-test times.

    @param items (list): the collected tests.
    @return (dict): nodeid to its estimated seconds.
    """
    path = os.path.join(_ROOT, "tests", f"durations.{TEST_STORE}.json")
    if not os.path.exists(path):
        return {item.nodeid: DURATIONS.get(item.nodeid, _UNTIMED) for item in items}
    with open(path, encoding="utf-8") as file:
        per_file = json.load(file)
    counts = Counter(item.nodeid.split("::")[0] for item in items)
    return {
        item.nodeid: per_file.get(name, _UNTIMED * counts[name]) / counts[name]
        for item in items
        for name in [item.nodeid.split("::")[0]]
    }


def _shard_of(items, total):
    """Spread tests over shards by their estimated duration, longest first, onto the lightest shard.

    @param items (list): the collected tests.
    @param total (int): the number of shards.
    @return (dict): nodeid to its shard, from 0.
    """
    seconds = _seconds(items)
    loads = [0.0] * total
    shards = {}
    for item in sorted(items, key=lambda item: (-seconds[item.nodeid], item.nodeid)):
        shard = min(range(total), key=lambda index: (loads[index], index))
        loads[shard] += seconds[item.nodeid]
        shards[item.nodeid] = shard
    return shards


def pytest_collection_modifyitems(config, items):
    """Drop the files no backend changes when asked, then keep one deterministic shard of the rest."""
    deselected = []
    if config.getoption("--store-tests-only"):
        deselected = [item for item in items if item.nodeid.split("::")[0] in NO_STORE_FILES]
        items[:] = [item for item in items if item.nodeid.split("::")[0] not in NO_STORE_FILES]
    if shard := config.getoption("--test-shard"):
        try:
            index, total = map(int, shard.split("/"))
            if not 1 <= index <= total:
                raise ValueError
        except ValueError as error:
            raise pytest.UsageError("--test-shard must be INDEX/TOTAL with 1 <= INDEX <= TOTAL") from error
        shards = _shard_of(items, total)
        deselected += [item for item in items if shards[item.nodeid] != index - 1]
        items[:] = [item for item in items if shards[item.nodeid] == index - 1]
    if deselected:
        config.hook.pytest_deselected(items=deselected)
