import asyncio
import importlib.util
import os
import re
import select
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

import pytest

import selfgraph
import selfgraph.mcp.server as srv
from selfgraph.errors import ValidationError
from selfgraph.runtime import GraphSettings

FACTS = {
    "entities": [{"name": "Ann", "type": "Person"}, {"name": "Acme", "type": "Company"}],
    "relations": [{"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}],
}
needs_http = pytest.mark.skipif(
    importlib.util.find_spec("mcp") is None or importlib.util.find_spec("kuzu") is None,
    reason="mcp and kuzu are needed",
)


def free_port() -> int:
    """Ask the OS for a port nothing listens on.

    @return (int): the port.
    """
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def listening(port: int) -> bool:
    """Whether something accepts connections on a local port.

    @param port (int): the port.
    @return (bool): True once the server listens.
    """
    with socket.socket() as s:
        return s.connect_ex(("127.0.0.1", port)) == 0


def post(url: str, headers: dict[str, str]) -> tuple[int, str]:
    """POST an empty JSON body and return the status and body, whatever the status.

    @param url (str): the endpoint.
    @param headers (dict[str, str]): extra request headers.
    @return (tuple[int, str]): the status and the response text.
    """
    request = urllib.request.Request(url, b"{}", {"Content-Type": "application/json", **headers}, method="POST")
    try:
        with urllib.request.urlopen(request) as response:
            return response.status, response.read().decode()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode()


async def session_calls(url: str, calls: list[tuple[str, dict]], token: str = "s3cret") -> list[dict]:
    """Open one MCP session over HTTP with the bearer token and call tools in order.

    @param url (str): the endpoint.
    @param calls (list[tuple[str, dict]]): the tool names and arguments.
    @param token (str): the bearer token to send.
    @return (list[dict]): each call's structured content.
    """
    import httpx2
    from mcp import ClientSession
    from mcp.client.streamable_http import streamable_http_client

    async with (
        httpx2.AsyncClient(headers={"Authorization": f"Bearer {token}"}) as http,
        streamable_http_client(url, http_client=http) as (read, write),
        ClientSession(read, write) as session,
    ):
        await session.initialize()
        return [(await session.call_tool(name, args)).structured_content for name, args in calls]


@pytest.fixture
def http_server(tmp_path):
    """Run `selfgraph mcp --transport http` on a free port with the token from SELFGRAPH_MCP_TOKEN.

    @param tmp_path (Path): a folder for the Kuzu file.
    @return (Iterator[str]): the endpoint URL while the server runs.
    """
    port = free_port()
    source = os.path.dirname(os.path.dirname(selfgraph.__file__))
    env = {**os.environ, "SELFGRAPH_MCP_TOKEN": "s3cret", "PYTHONPATH": source}
    command = [sys.executable, "-m", "selfgraph", "--store", "kuzu", "--uri", str(tmp_path / "g.kuzu")]
    proc = subprocess.Popen([*command, "mcp", "--transport", "http", "--port", str(port)], env=env)
    try:
        deadline = time.monotonic() + 30
        while not listening(port):
            assert proc.poll() is None and time.monotonic() < deadline
            time.sleep(0.1)
        yield f"http://127.0.0.1:{port}/mcp"
    finally:
        proc.terminate()
        proc.wait(10)


@needs_http
def test_http_server_needs_the_token_a_loopback_host_and_keeps_hints_and_evidence_per_session(http_server):
    assert post(http_server, {}) == (401, '{"error":"a valid bearer token is required"}')
    assert post(http_server, {"Authorization": "Bearer wrong"})[0] == 401
    assert post(http_server, {"Host": "evil.example:80"}) == (
        403,
        '{"error":"the Host header must name a loopback address"}',
    )
    assert post(http_server, {"Origin": "http://evil.example"}) == (
        403,
        '{"error":"the Origin header must name a loopback address"}',
    )
    numbered = ("retrieve", {"query": "Ann", "numbered": True})
    calls = [("list_namespaces", {}), ("nope", {}), ("nope", {}), ("insert_facts", {"facts": FACTS}), numbered]
    first = asyncio.run(session_calls(http_server, [*calls, numbered]))
    second = asyncio.run(session_calls(http_server, [calls[1], numbered]))
    assert first[0]["active"] == "default"
    assert first[1]["error"] == "unknown tool 'nope'" and "hint" in first[1]
    assert "hint" not in first[2]
    assert "hint" in second[0]
    held = len(first[4]["evidence"])
    assert held and first[5]["evidence"][0]["n"] == held + 1
    assert second[1]["evidence"][0]["n"] == 1


@needs_http
@pytest.mark.parametrize("flags", [[], ["--token", "fixed-token"]])
def test_http_server_on_loopback_always_needs_a_token_announces_itself_and_logs_refusals(tmp_path, flags):
    port = free_port()
    source = os.path.dirname(os.path.dirname(selfgraph.__file__))
    env = {k: v for k, v in os.environ.items() if k != "SELFGRAPH_MCP_TOKEN"} | {"PYTHONPATH": source}
    command = [sys.executable, "-m", "selfgraph", "--store", "kuzu", "--uri", str(tmp_path / "g.kuzu")]
    proc = subprocess.Popen(
        [*command, "mcp", "--transport", "http", "--port", str(port), *flags],
        env=env,
        stderr=subprocess.PIPE,
        text=True,
    )
    url = f"http://127.0.0.1:{port}/mcp"
    try:
        token = "fixed-token"
        assert select.select([proc.stderr], [], [], 30)[0], "no startup line on stderr"
        line = proc.stderr.readline()
        if flags:
            assert line == (
                f"selfgraph mcp: serving {url}; every request must send the bearer token from --token or "
                "SELFGRAPH_MCP_TOKEN\n"
            )
        else:
            found = re.fullmatch(
                rf"selfgraph mcp: serving {url}; no token was set, so every request must send "
                r"'Authorization: Bearer ([A-Za-z0-9_-]{43})'; set a fixed token with --token or SELFGRAPH_MCP_TOKEN\n",
                line,
            )
            assert found, line
            token = found.group(1)
        deadline = time.monotonic() + 30
        while not listening(port):
            assert proc.poll() is None and time.monotonic() < deadline
            time.sleep(0.1)
        assert post(url, {}) == (401, '{"error":"a valid bearer token is required"}')
        assert asyncio.run(session_calls(url, [("list_namespaces", {})], token))[0]["active"] == "default"
    finally:
        proc.terminate()
        rest = proc.communicate(timeout=10)[1]
    assert "selfgraph mcp: refused a request from 127.0.0.1 with 401: a valid bearer token is required" in rest
    assert "no token was set" not in rest and "serving" not in rest


def test_http_options_refuse_a_short_token_only_off_loopback(monkeypatch):
    monkeypatch.delenv("SELFGRAPH_MCP_TOKEN", raising=False)
    with pytest.raises(ValidationError) as caught:
        srv._http_options("0.0.0.0", 8765, "a")
    assert (caught.value.code, caught.value.field, str(caught.value).splitlines()[0]) == (
        "invalid_setting",
        "token",
        "host '0.0.0.0' is not a loopback address, so the token must be at least 16 characters, got 1; pass a "
        "random one, such as the output of openssl rand -hex 32",
    )
    assert srv._http_options("127.0.0.1", 8765, "a") == ("127.0.0.1", 8765, "a")
    assert srv._http_options("0.0.0.0", "8765", "x" * 16) == ("0.0.0.0", 8765, "x" * 16)


@pytest.mark.parametrize(
    ("options", "field", "message"),
    [
        (
            {"host": "0.0.0.0"},
            "token",
            "host '0.0.0.0' is not a loopback address, so the server needs a token; pass --token "
            "(or SELFGRAPH_MCP_TOKEN)",
        ),
        ({"port": "http"}, "port", "port must be an integer from 1 to 65535, got 'http'"),
        ({"port": 70000}, "port", "port must be an integer from 1 to 65535, got 70000"),
    ],
)
def test_run_http_refuses_bad_options_before_serving(monkeypatch, tmp_path, options, field, message):
    monkeypatch.delenv("SELFGRAPH_MCP_TOKEN", raising=False)
    with pytest.raises(ValidationError) as caught:
        srv.run_http(GraphSettings(store="kuzu", uri=str(tmp_path / "g.kuzu")), **options)
    assert (caught.value.code, caught.value.field, str(caught.value).splitlines()[0]) == (
        "invalid_setting",
        field,
        message,
    )
