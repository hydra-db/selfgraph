import io
import json

import pytest
from helpers import run

import selfgraph.cli as cli
import selfgraph.mcp.server as srv

TABLES = [
    {
        "name": "sales.orders",
        "columns": [
            {"name": "amount", "type": "numeric", "nullable": False},
            {"name": "customer_id", "references": "sales.customers"},
        ],
    },
    {"name": "sales.customers", "columns": [{"name": "email", "type": "text"}]},
]


def assert_draft(draft):
    assert [entity["name"] for entity in draft["entities"]] == ["Order", "Customer"]
    prop = draft["entities"][0]["properties"][0]
    assert {**prop, "description": prop.get("description")} == {
        "name": "amount",
        "type": "float",
        "required": True,
        "description": None,
    }
    assert draft["relations"][0]["type"] == "HAS_CUSTOMER"
    assert draft["relations"][0]["from"]["types"] == ["Order"]
    assert draft["relations"][0]["to"]["types"] == ["Customer"]
    assert all(not entity["certified"] for entity in draft["entities"])


def test_cli_from_tables_file_and_stdin_without_connection(tmp_path, capsys, monkeypatch):
    def no_connection(*args, **kwargs):
        pytest.fail("drafting opened a connection")

    monkeypatch.setattr(cli, "build_graph", no_connection)
    path = tmp_path / "tables.json"
    path.write_text(json.dumps(TABLES))
    for source in [str(path), "-"]:
        monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps(TABLES)))
        assert cli.main(["schema", "from-tables", source]) == 0
        draft = json.loads(capsys.readouterr().out)
        assert draft["name"] is None
        assert_draft(draft)


@pytest.mark.parametrize("tables", [{}, [1], [{"columns": []}]])
def test_cli_from_tables_rejects_invalid_metadata(tables, capsys, monkeypatch):
    monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps(tables)))
    assert cli.main(["schema", "from-tables", "-"]) == 2
    assert "error[invalid_argument]: tables" in capsys.readouterr().err


@pytest.mark.parametrize("read_only", [False, True])
def test_mcp_from_tables_is_registered_and_drafts_without_connection(read_only, monkeypatch):
    async def no_connection():
        pytest.fail("drafting opened a connection")

    monkeypatch.setattr(srv, "_graph_handle", no_connection)
    monkeypatch.setattr(srv._state, "settings", srv.settings_from_env(read_only=read_only, tools="all"))
    server = srv.build_server()
    tools = {tool.name: tool for tool in run(server.list_tools())}
    assert tools["draft_schema_from_tables"].annotations.model_dump(by_alias=True)["readOnlyHint"]
    result = run(server.call_tool("draft_schema_from_tables", {"tables": TABLES, "name": "Sales"}))
    assert not result.is_error
    draft = result.structured_content
    assert draft["name"] == "Sales"
    assert_draft(draft)
