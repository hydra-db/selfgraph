import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from helpers import run

from selfgraph import HydraDBCloudStore, SelfGraphError, TransientError
from selfgraph.runtime import GraphSettings, check_settings
from selfgraph.stores import hydradb_cloud

KEY = "sk-test-secret"


@pytest.fixture
def api():
    opened = []

    def start(answer):
        sent = []

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            log_message = print

            def do_POST(self):
                raw = self.rfile.read(int(self.headers["Content-Length"]))
                sent.append({**json.loads(raw), "to": (self.path, self.headers["Authorization"]), "size": len(raw)})
                status, reply = answer()
                self.close_connection = status is None
                if status is not None:
                    body = json.dumps(reply).encode()
                    self.send_response(status)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True).start()
        store = HydraDBCloudStore("acme", api_key=KEY, uri=f"http://127.0.0.1:{server.server_port}")
        opened.append((server, store))
        return sent, server, store

    yield start
    for server, store in opened:
        run(store.close())
        server.shutdown()
        server.server_close()


def rows(*found):
    return 200, {"success": True, "data": list(found)}


def test_a_node_read_projects_its_properties_and_keeps_its_own_id(api):
    sent, _, store = api(lambda: rows({"n": {"id": "person:ann", "name": "Ann", "_keys": ["ann"]}}))
    assert run(store.get_node("default", "Entity", "person:ann")) == {"id": "person:ann", "name": "Ann"}
    assert sent[0]["to"] == ("/byog/query", f"Bearer {KEY}")
    assert (sent[0]["database"], sent[0]["collection"]) == ("acme", "selfgraph")


def test_a_write_over_the_request_limit_is_split(api):
    sent, _, store = api(lambda: rows())
    run(store.upsert_nodes("default", "Chunk", [(f"c{i}", {"id": f"c{i}", "text": "é" * 20_000}) for i in range(20)]))
    assert [row["id"] for r in sent for row in r["params"]["rows"]] == [f"c{i}" for i in range(20)]
    assert len(sent) > 1 and max(r["size"] for r in sent) <= 256 * 1024


@pytest.mark.parametrize(
    ("status", "code", "transient"),
    [
        (0, "store_unreachable", False),
        (400, "cypher_run_limit", False),
        (401, "store_auth_failed", False),
        (402, "plan_limit", False),
        (403, "store_auth_failed", False),
        (404, "database_not_found", False),
        (413, "write_too_large", False),
        (429, "store_busy", True),
        (500, "store_busy", True),
        (None, "connection_lost", True),
    ],
)
def test_each_failure_has_a_code_and_never_shows_the_key(api, status, code, transient):
    _, server, store = api(lambda: (status, {"detail": {"message": "over the execution time budget"}}))
    if status == 0:
        server.shutdown()
        server.server_close()
    with pytest.raises(SelfGraphError) as raised:
        run(store.get_node("default", "Entity", "x"))
    assert raised.value.code == code and isinstance(raised.value, TransientError) is transient
    assert not status or "over the execution time budget" in str(raised.value)
    assert KEY not in f"{raised.value!r}{store.__dict__}"


def test_a_write_waits_for_the_lease_and_frees_it(api, monkeypatch):
    monkeypatch.setattr(hydradb_cloud, "_WRITE_WAIT", 0.15)
    free = [False, True]
    sent, _, store = api(lambda: rows({"holder": "me"}) if free and free.pop(0) else rows())

    async def write():
        async with store.transaction():
            await store.upsert_node("default", "Entity", "x", {"id": "x"})

    run(write())
    take, again, _, release = sent
    assert take["params"]["holder"] == again["params"]["holder"] == release["params"]["holder"]
    assert release["query"].endswith("SET l.holder = '', l.until = 0")
    with pytest.raises(TransientError) as raised:
        run(write())
    assert raised.value.code == "write_conflict"


def test_opening_a_ready_collection_takes_one_request(api):
    sent, _, store = api(lambda: rows({"id": "backfilled"}))
    run(store.initialize())
    assert len(sent) == 1


@pytest.mark.parametrize(
    ("settings", "field"),
    [
        ({"auth": ("neo4j", KEY)}, "auth"),
        ({"auth": f"{KEY}\n"}, "auth"),
        ({"database": None}, "database"),
        ({"uri": "http://api.hydradb.com"}, "uri"),
        ({"uri": f"https://{KEY}@api.hydradb.com"}, "uri"),
    ],
)
def test_settings_are_checked_before_any_request(settings, field):
    valid = {"store": "hydradb-cloud", "auth": KEY, "database": "acme"}
    check_settings(GraphSettings(**valid))
    with pytest.raises(SelfGraphError) as raised:
        check_settings(GraphSettings(**{**valid, **settings}))
    assert (raised.value.code, raised.value.field) == ("invalid_setting", field)
    assert KEY not in str(raised.value)
