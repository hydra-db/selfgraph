import importlib.util

import pytest
from helpers import mcp_session, run

import selfgraph.mcp.server as srv
from selfgraph.cli import main
from selfgraph.errors import ValidationError
from selfgraph.runtime import GraphSettings, check_settings, settings_from_env

needs_mcp = pytest.mark.skipif(importlib.util.find_spec("mcp") is None, reason="mcp is not installed")


def test_read_only_setting_takes_booleans_and_truthy_words(monkeypatch):
    for value, expected in ((None, False), (True, True), (False, False), ("", False), (" Yes ", True), ("ON", True)):
        assert check_settings(GraphSettings(read_only=value)).read_only is expected
    for word in ("1", "true", "0", "false", "no", "off"):
        assert check_settings(GraphSettings(read_only=word)).read_only is (word in ("1", "true"))
    monkeypatch.setenv("SELFGRAPH_READ_ONLY", "1")
    assert check_settings(settings_from_env()).read_only is True
    for bad in ("maybe", "2", 1):
        with pytest.raises(ValidationError) as exc:
            check_settings(GraphSettings(read_only=bad))
        assert (exc.value.code, exc.value.field) == ("invalid_setting", "read_only")
        assert str(exc.value) == f"read_only must be true or false (1, true, yes, on, 0, false, no, off), got {bad!r}"


def test_cli_read_only_flag_and_bad_variable(capsys, monkeypatch):
    seen = []
    monkeypatch.setattr(srv, "run_stdio", seen.append)
    assert main(["--store", "kuzu", "--uri", "x.kuzu", "mcp", "--read-only"]) == 0
    assert main(["--store", "kuzu", "--uri", "x.kuzu", "mcp"]) == 0
    assert [s.read_only for s in seen] == [True, False]
    monkeypatch.setenv("SELFGRAPH_READ_ONLY", "maybe")
    for command in ("version", "mcp"):
        assert main(["--store", "kuzu", "--uri", "x.kuzu", command]) == 2
        assert "error[invalid_setting]: read_only must be true or false" in capsys.readouterr().err


@needs_mcp
def test_read_only_server_lists_only_reads_and_refuses_writes():
    with mcp_session(prefix="ro"):
        assert len(run(srv.build_server().list_tools())) == 57
        assert srv.build_server().instructions == srv.INSTRUCTIONS
    try:
        with mcp_session(prefix="ro", read_only="true"):
            server = srv.build_server()
            listed = run(server.list_tools())
            names = {t.name for t in listed}
            assert len(names) == 30 and {"list_namespaces", "use_namespace", "retrieve", "check_citations"} <= names
            assert not names & {
                "insert_facts",
                "create_entity",
                "maintenance_decay",
                "certify_relation",
                "sync_folder",
                "maintenance_rename_type",
                "maintenance_migrate_attributes",
            }
            assert all(
                t.annotations.model_dump(by_alias=True)["readOnlyHint"] or t.name == "use_namespace" for t in listed
            )
            assert server.instructions == srv.READ_ONLY_INSTRUCTIONS != srv.INSTRUCTIONS
            assert server.instructions.startswith(srv.INSTRUCTIONS) and "read-only" in server.instructions
            for name in ("insert_facts", "delete_entity", "maintenance_prune"):
                result = run(server.call_tool(name, {}))
                assert result.is_error
                assert result.structured_content["error"] == f"unknown tool {name!r}"
                assert result.structured_content["code"] == "invalid_argument"
            assert run(server.call_tool("check_readiness", {})).structured_content["reachable"] is True
    finally:
        run(srv.configure())
