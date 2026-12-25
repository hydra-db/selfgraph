from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest
from helpers import mcp_session, run

from selfgraph import InsertResult

ROOT = Path(__file__).resolve().parents[1]


def _gen_spec():
    """Load scripts/gen_spec.py as a module.

    @return (ModuleType): the generator module.
    """
    spec = importlib.util.spec_from_file_location("gen_spec", ROOT / "scripts" / "gen_spec.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_insert_result_fields_are_described_and_typescript_jsdoc_is_generated_from_them(capsys):
    gen = _gen_spec()
    schema = InsertResult.model_json_schema()
    assert schema["properties"]["source_version"]["description"]
    assert all("description" in field for field in schema["$defs"]["Relation"]["properties"].values())
    assert gen.main(["--check"]) == 0, capsys.readouterr().err
    text = gen.TS_MODELS.read_text()
    drifted = text.replace("  quote: string | null;", "  quote: string | null;\n  page: number;", 1)
    drifted = drifted.replace("/** The display name. */", "/** Old text. */", 1)
    rendered, problems = gen.render_ts(drifted)
    assert problems == ["Evidence.page: only in TypeScript"]
    assert "/** Old text. */" not in rendered and "/** The display name. */" in rendered
    rendered, problems = gen.render_ts(text.replace("  placeholder: boolean;\n", "", 1))
    assert problems == ["Entity.placeholder: only in Python"]


FACTS = {
    "entities": [{"name": "Ann", "type": "Person"}, {"name": "Acme", "type": "Company"}],
    "relations": [
        {
            "from_entity": "person:ann",
            "type": "WORKS_AT",
            "to_entity": "company:acme",
            "properties": {"role": "engineer"},
            "evidence": [{"source_id": "doc", "quote": "Ann works at Acme."}],
        }
    ],
    "preferences": [{"subject_entity": "person:ann", "key": "employer", "value_entity": "company:acme"}],
    "decisions": [{"id": "decision:join", "title": "Join Acme", "actor_entity": "person:ann"}],
}


def test_every_mcp_tool_option_is_described():
    pytest.importorskip("mcp")
    from selfgraph.mcp.spec import OPTIONS, TOOL_OPTIONS

    with mcp_session(prefix="options") as srv:
        tools = {t.name: t.input_schema["properties"] for t in run(srv.build_server().list_tools())}
    assert [f"{t}.{k}" for t, props in tools.items() for k, prop in props.items() if not prop.get("description")] == []
    assert set(OPTIONS) <= {name for props in tools.values() for name in props}
    assert all(set(own) <= set(tools[tool]) for tool, own in TOOL_OPTIONS.items())
    assert tools["search"]["k"]["description"] != tools["retrieve"]["k"]["description"]


def test_typed_mcp_results_match_the_output_schema_the_tool_advertises():
    pytest.importorskip("mcp")
    from jsonschema import Draft202012Validator

    from selfgraph.mcp.spec import TOOL_RESULTS

    with mcp_session(prefix="outputs") as srv:
        server = srv.build_server()
        schemas = {tool.name: tool.output_schema for tool in run(server.list_tools())}
        assert {name for name, schema in schemas.items() if "anyOf" in schema} == set(TOOL_RESULTS)
        assert not Draft202012Validator(schemas["get_entity"]).is_valid({"result": {"id": "person:ann"}})
        assert not Draft202012Validator(schemas["insert_facts"]).is_valid({"entities": ["person:ann"]})
        called = set()

        def call(tool, **args):
            called.add(tool)
            content = run(server.call_tool(tool, args)).structured_content
            Draft202012Validator(schemas[tool]).validate(content)
            return content

        text = {"text": "Ann works at Acme.", "source_id": "doc", "facts": FACTS}
        assert call("insert_text", **text)["entities"] == ["person:ann", "company:acme"]
        assert call("upsert_text", **text, replace_source=True, full_result=True)["entities"][0]["name"] == "Ann"
        call("insert_facts", facts=FACTS)
        call("upsert_facts", facts=FACTS, full_result=True)
        run(server.call_tool("create_entity", {"name": "Annie", "type": "Person"}))
        run(server.call_tool("merge_entities", {"survivor_id": "person:ann", "absorbed_id": "person:annie"}))
        assert call("entity_merges", id="person:ann")["items"]
        rid = call("list_relations")["items"][0]["id"]
        assert call("relation_evidence", id=rid)["items"]
        pid = call("list_preferences")["items"][0]["id"]
        for tool, args in [
            ("get_entity", {"id": "person:ann"}),
            ("get_entity", {"id": "person:nobody"}),
            ("get_entity", {"id": 5}),
            ("list_entities", {}),
            ("list_entities", {"type": "Nothing"}),
            ("find_entities", {"name": "Ann"}),
            ("entity_evidence", {"id": "person:ann"}),
            ("get_relation", {"id": rid}),
            ("relation_versions", {"id": rid}),
            ("get_preference", {"id": pid}),
            ("preference_versions", {"id": pid}),
            ("get_decision", {"id": "decision:join"}),
            ("list_decisions", {}),
        ]:
            call(tool, **args)
        assert called == set(TOOL_RESULTS)
