from __future__ import annotations

import logging
from dataclasses import dataclass

from helpers import run

from selfgraph import SelfGraph, SQLiteStore
from selfgraph.stores.falkordb import FalkorDBStore
from selfgraph.stores.hydradb import HydraDBStore
from selfgraph.stores.kuzu import KuzuStore

WARNING = (
    "{} isolates writes only within one store object in one process; writers in other processes or "
    "on other store objects for the same graph can exceed max_count and lose merges, so route writes "
    "through one store object (docs/backends.md#concurrency)"
)


@dataclass
class _Store:
    isolates_processes: bool | None = None

    async def initialize(self) -> None:
        return None

    async def get_node(self, ns: str, label: str, node_id: str) -> None:
        return None


def _warnings(caplog, store: _Store) -> list[str]:
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="selfgraph"):
        first = SelfGraph(store)
        run(first.initialize())
        run(first.initialize())
        run(SelfGraph(store, namespace="other").initialize())
    return [r.getMessage() for r in caplog.records]


def test_every_built_in_auto_commit_store_isolates_processes():
    assert FalkorDBStore.isolates_processes is True
    assert HydraDBStore.isolates_processes is True
    assert KuzuStore.isolates_processes is True
    assert SQLiteStore.isolates_processes is True


def test_only_an_unisolated_store_warns_once_at_startup(caplog):
    assert _warnings(caplog, _Store(False)) == [WARNING.format("_Store")]
    assert _warnings(caplog, _Store(True)) == []
    assert _warnings(caplog, _Store()) == []


def test_a_sqlite_store_does_not_warn(caplog, tmp_path):
    for path in (":memory:", str(tmp_path / "graph.sqlite")):
        store = SQLiteStore(path)
        assert _warnings(caplog, store) == []
        run(store.close())
