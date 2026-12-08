from __future__ import annotations

import asyncio
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from selfgraph import SelfGraph, SyncSelfGraph, ValidationError
from selfgraph._telemetry import UsageReporter, telemetry_url
from selfgraph.cli import build_parser
from selfgraph.runtime import build_graph, settings_from_env


@pytest.fixture
def receiver():
    reports, statuses = [], []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            reports.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            self.send_response(statuses.pop(0) if statuses else 202)
            self.send_header("Content-Length", "0")
            self.send_header("Location", "/redirected")
            self.end_headers()

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/usage", reports, statuses
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


@pytest.mark.parametrize("enabled", [False, None])
def test_telemetry_disabled_creates_no_worker_or_requests(receiver, enabled):
    url, reports, _ = receiver

    async def check():
        before = asyncio.all_tasks()
        store = SimpleNamespace(initialize=AsyncMock(), close=AsyncMock())
        options = {} if enabled is None else {"telemetry": enabled}
        graph = SelfGraph(store, telemetry_url=url, **options)
        with pytest.raises(ValidationError):
            await graph.search("")
        await graph.close()
        assert graph._telemetry is None
        assert asyncio.all_tasks() == before

    asyncio.run(check())
    assert reports == []


def test_telemetry_api_sends_only_allowlisted_counts(receiver):
    url, reports, _ = receiver
    private = "PRIVATE_NAME_QUERY_PROMPT_PARAMETER_PATH_PASSWORD"

    async def check():
        store = SimpleNamespace(initialize=AsyncMock(side_effect=RuntimeError(private)), close=AsyncMock())
        graph = SelfGraph(store, namespace=private, telemetry=True, telemetry_url=url)
        with pytest.raises(ValidationError):
            await graph.search("")
        with pytest.raises(RuntimeError, match=private):
            await graph.search(private)
        assert reports == []
        await graph.close()
        await graph.close()

    asyncio.run(check())
    assert len(reports) == 1
    report = reports[0]
    assert set(report) == {"schema_version", "sdk", "version", "os", "arch", "operations", "errors"}
    assert report["schema_version"] == 1 and report["sdk"] == "python"
    assert set(report["operations"]) == {"search"}
    assert sum(report["operations"]["search"]) == 2
    assert report["errors"] == {"invalid_argument": 1, "internal_error": 1}
    assert private not in json.dumps(report)


@pytest.mark.parametrize("statuses,attempts", [([503, 202], 2), ([429, 202], 2), ([400], 1), ([302], 1)])
def test_telemetry_delivery_retries_only_transient_failures(receiver, statuses, attempts):
    url, reports, responses = receiver
    responses.extend(statuses)

    async def check():
        reporter = UsageReporter(url)
        assert await reporter.measure("selfgraph.retrieve", asyncio.sleep(0, result=42)) == 42
        await reporter.close()

    asyncio.run(check())
    assert len(reports) == attempts
    assert all(report == reports[0] for report in reports)


def test_telemetry_failed_receiver_does_not_fail_graph(receiver):
    url, _, statuses = receiver
    statuses.extend([503, 503])

    async def check():
        reporter = UsageReporter(url)
        result = object()
        assert await reporter.measure("selfgraph.retrieve", asyncio.sleep(0, result=result)) is result
        await reporter.close()
        assert reporter.task.done()

    asyncio.run(check())


def test_telemetry_cli_env_mcp_and_sync_settings(receiver, monkeypatch):
    url, reports, _ = receiver
    monkeypatch.setenv("SELFGRAPH_TELEMETRY", "true")
    monkeypatch.setenv("SELFGRAPH_TELEMETRY_URL", url)
    parsed = build_parser().parse_args(["--telemetry", "false", "mcp"])
    assert parsed.telemetry == "false"
    store = SimpleNamespace(initialize=AsyncMock(), close=AsyncMock())
    graph = build_graph(settings_from_env(telemetry=parsed.telemetry), store)
    assert graph._telemetry is None
    asyncio.run(graph.close())
    sync = SyncSelfGraph(store, telemetry=True, telemetry_url=url)
    with pytest.raises(ValidationError):
        sync.search("")
    sync.close()
    assert len(reports) == 1

    async def check():
        from selfgraph.mcp import server

        monkeypatch.setattr(SelfGraph, "namespaces", AsyncMock(return_value=[]))
        graph = build_graph(settings_from_env(), store)
        await server.configure(settings_from_env())
        monkeypatch.setattr(server, "_graph", graph)
        with pytest.raises(ValidationError):
            await server.search("")
        await server.use_namespace("PRIVATE_NAMESPACE")
        with pytest.raises(ValidationError):
            await server.search("")
        await server.close()

    asyncio.run(check())
    assert len(reports) == 2
    assert sum(reports[-1]["operations"]["search"]) == 2
    assert "PRIVATE_NAMESPACE" not in json.dumps(reports)
    from selfgraph import cli

    monkeypatch.setattr(cli, "build_graph", lambda settings: build_graph(settings, store))
    monkeypatch.setattr(cli, "_utf8_stdio", lambda: None)
    assert cli.main(["--telemetry", "true", "--telemetry-url", url, "search", ""]) == 2
    assert len(reports) == 3


def test_telemetry_stalled_receiver_has_a_bounded_shutdown(monkeypatch):
    async def check():
        reporter = UsageReporter("https://example.com/usage")
        stalled = AsyncMock()

        async def post(payload):
            await stalled(payload)
            await asyncio.sleep(60)

        monkeypatch.setattr(reporter, "_post", post)
        assert await reporter.measure("selfgraph.retrieve", asyncio.sleep(0, result=42)) == 42
        await asyncio.wait_for(reporter.close(), 2)
        assert stalled.call_count == 2
        assert reporter.task.done()

    asyncio.run(check())


def test_telemetry_periodic_batches_do_not_repeat_completed_counts(monkeypatch):
    from selfgraph import _telemetry

    monkeypatch.setattr(_telemetry, "INTERVAL", 0.001)

    async def check():
        reporter = UsageReporter("https://example.com/usage")
        delivered = asyncio.Event()
        batches = []

        async def send(payload):
            batches.append(json.loads(payload))
            delivered.set()

        monkeypatch.setattr(reporter, "_send", send)
        await reporter.measure("selfgraph.retrieve", asyncio.sleep(0))
        await asyncio.wait_for(delivered.wait(), 1)
        delivered.clear()
        await reporter.measure("selfgraph.search", asyncio.sleep(0))
        await asyncio.wait_for(delivered.wait(), 1)
        await reporter.close()
        assert [set(batch["operations"]) for batch in batches] == [{"retrieve"}, {"search"}]

    asyncio.run(check())


def test_telemetry_defaults_to_the_hosted_receiver():
    assert telemetry_url(True, None) == "https://telemetry.hydradb.com/v1/selfgraph-usage"
    assert telemetry_url(True, "https://example.com/r") == "https://example.com/r"
    assert telemetry_url(False, None) is None
