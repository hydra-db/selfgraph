import asyncio
import json
import re
import shlex
import shutil
import socket
import subprocess
from pathlib import Path

import pytest

pytest.importorskip("mcp")
from starlette.testclient import TestClient

from selfgraph import SQLiteStore, SyncSelfGraph
from selfgraph.cli import main
from selfgraph.errors import ValidationError
from selfgraph.mcp import server as srv
from selfgraph.runtime import GraphSettings
from selfgraph.studio import server as studio

BASE = "http://127.0.0.1:4747"
TEXT = "\n".join(f"Line {n}: Ann works at Acme." for n in range(400))


@pytest.fixture
def store(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    with SyncSelfGraph(store=SQLiteStore(path)) as graph:
        facts = {
            "entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}],
            "relations": [{"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}],
        }
        graph.insert.text(TEXT, source_id="intro", facts=facts)
    return path


def client(store, **settings):
    asyncio.run(srv.configure(GraphSettings(store="sqlite", uri=store, tools="all", **settings)))
    headers = {"origin": BASE, "content-type": "application/json", "authorization": "Bearer secret"}
    return TestClient(studio.build_app("secret"), base_url=BASE, headers=headers)


@pytest.mark.parametrize("bearer", [None, "", "Bearer wrong", "secret", "Basic secret"])
def test_studio_api_answers_only_the_bearer_token(store, bearer):
    with client(store) as http:
        del http.headers["authorization"]
        headers = {} if bearer is None else {"authorization": bearer}
        assert http.post("/api/meta", headers=headers).status_code == 401
        assert http.post("/api/meta", headers={"authorization": "Bearer secret"}).json()["namespace"] == "default"


@pytest.mark.parametrize(
    ("header", "status"),
    [
        ({"origin": "http://127.0.0.1:9999"}, 403),
        ({"origin": "http://localhost:4747"}, 403),
        ({"origin": "null"}, 403),
        ({"content-type": "text/plain"}, 415),
        ({"content-type": "application/x-www-form-urlencoded"}, 415),
    ],
)
def test_studio_api_refuses_cross_origin_or_non_json_calls(store, header, status):
    call = json.dumps({"name": "delete_entity", "args": {"id": "person:ann"}})
    with client(store) as http:
        assert http.post("/api/tool", content=call, headers=header).status_code == status
        assert "person:ann" in {e["id"] for e in http.post("/api/records").json()["entities"]}


def test_studio_page_localhost_tool_allowlist_and_read_only(store):
    with client(store) as http:
        page = http.get("/", headers={"authorization": ""})
        assert "SelfGraph Studio" in page.text and "set-cookie" not in page.headers
        refused = http.post("/api/tool", json={"name": "run_cypher", "args": {"query": "RETURN 1"}})
        assert (refused.status_code, "run_cypher" in refused.json()["error"]) == (403, True)
        assert [http.post("/api/tool", json=body).status_code for body in ({}, [], {"name": 5})] == [403, 403, 403]
        assert http.post("/api/tool", json={"name": "list_decisions"}).json() == {}
        http.base_url = "http://localhost:4747"
        http.headers["origin"] = "http://localhost:4747"
        assert http.post("/api/meta").status_code == 200
    pages = "".join(path.read_text(encoding="utf-8") for path in studio.STATIC.glob("*.js"))
    called = set(re.findall(r'(?:\b(?:call|write)\(|"/api/tool", \{\s*name: )"([a-z_]+)"', pages))
    listed = set(re.findall(r'\ball\("(list_[a-z_]+)"', pages))
    assert called | listed == studio._TOOLS
    with client(store, read_only=True) as http:
        assert http.post("/api/meta").json()["read_only"] is True
        assert "error" in http.post("/api/tool", json={"name": "delete_entity", "args": {"id": "person:ann"}}).json()
        assert len(http.post("/api/records").json()["entities"]) == 2


def test_studio_records_evidence_hand_writes_history_and_generation(store):
    with client(store) as http:
        records = http.post("/api/records").json()
        [version] = records["versions"]
        assert records["texts"][version["id"]].count("\n") > 300
        assert records["texts"][version["id"]].strip() == TEXT.strip()
        assert {e["source_version"] for e in records["evidence"]} == {version["id"]}
        first = http.post("/api/generation").json()["generation"]
        assert first and http.post("/api/generation").json()["generation"] == first

    with SyncSelfGraph(store=SQLiteStore(store)) as graph:
        graph.relations.create("person:ann", "FOUNDED", "company:acme", event_time="2020-01-01")
        graph.entities.create("Vim", "Tool")
        made = graph.preferences.create("person:ann", "editor", "tool:vim", strength=0.4, event_time="2020-01-01")
        graph.preferences.update(made.id, strength=0.9, event_time="2022-01-01")
        graph.insert.facts(
            {"relations": [{"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}]}
        )
        graph.sources.erase("intro")
    with client(store) as http:
        assert http.post("/api/records").json()["evidence"] == []
        past = http.post("/api/records", json={"as_of": "2021-01-01"}).json()
        assert [r["type"] for r in past["relations"]] == ["FOUNDED"]
        assert [p["strength"] for p in past["preferences"]] == [0.4]
        assert http.post("/api/records", json={"as_of": "2019-01-01"}).json()["preferences"] == []
        gen = http.post("/api/generation").json()["generation"]
        http.post("/api/tool", json={"name": "delete_entity", "args": {"id": "company:acme"}})
        assert http.post("/api/generation").json()["generation"] not in (None, gen)


def test_studio_namespaces_branch_and_stale_tab_guard(store, monkeypatch, tmp_path):
    subprocess.run(["git", "init", "-q", "-b", "main", str(tmp_path)], check=True)
    monkeypatch.chdir(tmp_path)
    with client(store, namespace_from="branch") as http:
        shown = http.post("/api/meta").json()["namespace"]
        assert shown == "default:branch:main"
        assert http.post("/api/meta", headers={"x-selfgraph-namespace": shown}).status_code == 200

    with SyncSelfGraph(store=SQLiteStore(store), namespace="team") as graph:
        graph.entities.create("Bo", "Person")
    with client(store) as http:
        assert (
            http.post("/api/tool", json={"name": "use_namespace", "args": {"namespace": "team"}}).json()["entities"]
            == 1
        )
        assert http.post("/api/meta").json()["namespace"] == "team"
        assert [e["id"] for e in http.post("/api/records").json()["entities"]] == ["person:bo"]
        stale = http.post(
            "/api/tool",
            json={"name": "delete_entity", "args": {"id": "person:bo"}},
            headers={"x-selfgraph-namespace": "default"},
        )
        assert (stale.status_code, "team" in stale.json()["error"]) == (409, True)
        assert "person:bo" in {
            e["id"] for e in http.post("/api/records", headers={"x-selfgraph-namespace": "team"}).json()["entities"]
        }


def test_studio_agents_malformed_config_and_credential_redaction(store, tmp_path, monkeypatch):
    home, project = tmp_path / "home", tmp_path / "project"
    (home / ".codex").mkdir(parents=True)
    project.mkdir()
    entry = {"command": "selfgraph", "args": ["mcp"], "env": {"SELFGRAPH_STORE": "sqlite", "SELFGRAPH_URI": store}}
    (project / ".mcp.json").write_text(json.dumps({"mcpServers": {"selfgraph": entry}}))
    (home / ".codex/config.toml").write_text('[mcp_servers.selfgraph]\ncommand = "selfgraph"\nargs = ["mcp"]\n')
    monkeypatch.setattr(studio.Path, "home", lambda: home)
    monkeypatch.chdir(project)
    with client(store) as http:
        meta = http.post("/api/meta").json()
    assert meta["agents"] == {
        "claude": "same",
        "cursor": "none",
        "vscode": "none",
        "gemini": "none",
        "windsurf": "none",
        "codex": "other",
    }
    assert meta["install"] == shlex.join(
        ["selfgraph", "--store", "sqlite", "--uri", store, "--namespace-from", "off", "install"]
    )

    (home / ".codex/config.toml").unlink()
    (project / ".codex").mkdir()
    (project / ".codex/config.toml").write_text('[mcp_servers.selfgraph]\ncommand = "selfgraph"\nargs = 5\n')
    with client(store) as http:
        assert http.post("/api/meta").json()["agents"]["codex"] == "none"

    assert (
        studio._agents(GraphSettings(store="neo4j", uri="bolt://neo4j:hunter2@localhost:7687"), tmp_path)["install"]
        == "selfgraph --store neo4j --namespace-from off install"
    )
    assert (
        studio._agents(GraphSettings(store="neo4j", namespace_from="branch"), tmp_path)["install"]
        == "selfgraph --store neo4j --namespace-from branch install"
    )
    path = tmp_path / "team@work.sqlite"
    assert studio._agents(GraphSettings(store="sqlite", uri=str(path)), tmp_path)["install"] == shlex.join(
        ["selfgraph", "--store", "sqlite", "--uri", str(path), "--namespace-from", "off", "install"]
    )

    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.chdir(tmp_path)
    (tmp_path / ".mcp.json").write_text(
        json.dumps(
            {
                "mcpServers": {
                    "selfgraph": {
                        "command": "selfgraph",
                        "env": {
                            "SELFGRAPH_STORE": "sqlite",
                            "SELFGRAPH_URI": store,
                            "SELFGRAPH_NAMESPACE_FROM": "branch",
                        },
                    }
                }
            }
        )
    )
    before = studio._agents(GraphSettings(store="sqlite", uri=store), tmp_path)
    assert main([*shlex.split(before["install"])[1:], "claude"]) == 0
    assert [
        a["agents"]["claude"] for a in (before, studio._agents(GraphSettings(store="sqlite", uri=store), tmp_path))
    ] == ["other", "same"]


def test_studio_socket_options_and_taken_port(monkeypatch):
    monkeypatch.setattr(studio.sys, "platform", "win32")
    with studio._listen(0) as bound:
        assert bound.getsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR) == 0
    bound = studio._listen(0)
    bound.listen()
    try:
        with pytest.raises(ValidationError) as caught:
            studio._listen(bound.getsockname()[1])
        assert (caught.value.code, caught.value.field) == ("invalid_setting", "port")
    finally:
        bound.close()


STATIC = Path(studio.__file__).parent / "static"
TAB_WALK = """
const [source, visits] = JSON.parse(require("fs").readFileSync(0, "utf8"));
const element = () => ({ classList: { toggle() {} }, setAttribute() {}, replaceChildren() {}, dataset: {} });
const elements = {};
const $ = (id) => (elements[id] ??= element());
const [A, B, div, ib, icon, queueMarks, sub] = Array(7).fill(() => "");
const [nav, trail, paper] = [{ children: [] }, element(), element()];
const panelTabs = ["review", "browse", "writes", "code"].map((key) => [key, "", key]);
const S = { tasks: [] };
let activeTab = "review", lastRoute = "#/review", detailReturn = null, projectInfo;
eval(source + ";globalThis.workspace = workspace");
console.log(JSON.stringify(visits.map(([page, scope]) => { S.scope = scope; workspace(page, "#/" + page); return [activeTab, detailReturn]; })));
"""


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_studio_highlights_the_tab_of_the_page_on_show():
    app = (STATIC / "app.js").read_text(encoding="utf-8")
    source = app[app.index("function workspace(") : app.index("function defaultId(")]

    def walk(*visits):
        return json.loads(
            subprocess.run(
                ["node", "-e", TAB_WALK], input=json.dumps([source, visits]), capture_output=True, text=True, check=True
            ).stdout
        )

    person, function = ("entity", "memory"), ("entity", "code")
    assert walk(("code", "code"), function, person, person, function) == [
        ["code", None],
        ["code", "#/code"],
        ["browse", "#/browse"],
        ["browse", "#/browse"],
        ["code", "#/code"],
    ]
    assert walk(("decisions", "memory"), person, function)[1:] == [["browse", "#/decisions"], ["code", "#/code"]]
    assert walk(("review", "memory"), person)[1] == ["review", "#/review"]
