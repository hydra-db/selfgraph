import socket
import sys
import time
import types

import pytest
from helpers import run

from selfgraph import FalkorDBStore, Neo4jStore, SelfGraph, StoreError


class _RefusingFalkorDB:
    calls: list[dict] = []

    def __init__(self, host="localhost", port=6379, socket_timeout=None, socket_connect_timeout=None):
        """Record the client options and refuse the connection.

        @param host (str): the host.
        @param port (int): the port.
        @param socket_timeout (float | None): the read timeout.
        @param socket_connect_timeout (float | None): the connect timeout.
        """
        self.calls.append({"host": host, "port": port, "socket_connect_timeout": socket_connect_timeout})
        raise ConnectionError("connection refused")


def test_connect_timeouts_are_seconds_and_falkordb_defaults_to_10(monkeypatch):
    server = socket.socket()
    server.bind(("127.0.0.1", 0))
    server.listen(8)
    port = server.getsockname()[1]
    store = Neo4jStore(f"bolt://127.0.0.1:{port}", connection_timeout=1, connection_acquisition_timeout=1)
    graph = SelfGraph(store=store)
    started = time.monotonic()
    try:
        with pytest.raises(StoreError) as raised:
            run(graph.entities.list())
        elapsed = time.monotonic() - started
        assert raised.value.code == "store_unreachable"
        assert 0.9 <= elapsed < 8
    finally:
        run(graph.close())
        server.close()
    module = types.ModuleType("falkordb.asyncio")
    module.FalkorDB = _RefusingFalkorDB
    monkeypatch.setitem(sys.modules, "falkordb", types.ModuleType("falkordb"))
    monkeypatch.setitem(sys.modules, "falkordb.asyncio", module)
    monkeypatch.setattr(_RefusingFalkorDB, "calls", [])
    for kwargs, expected in (({}, 10.0), ({"socket_timeout": 2}, 10.0), ({"socket_connect_timeout": 0.25}, 0.25)):
        falkor = FalkorDBStore("127.0.0.1", 1, **kwargs)
        with pytest.raises(StoreError) as raised:
            run(falkor.run_cypher("RETURN 1"))
        assert raised.value.code == "store_unreachable"
        assert _RefusingFalkorDB.calls[-1] == {"host": "127.0.0.1", "port": 1, "socket_connect_timeout": expected}
        run(falkor.close())
