import importlib.util
from datetime import datetime, timezone

import pytest
from helpers import cli, fresh_graph, mcp_session, run

from selfgraph import SelfGraph, ValidationError

FACTS = {
    "entities": [
        {"type": "person", "name": "Ann", "properties": {"age": 30, "born": "1990-01-02", "tags": ["a"]}},
        {"type": "Person", "name": "Bob", "properties": {"age": 30.5, "born": "long ago", "nick": None}},
        {"type": "Person", "name": "Cy", "properties": {"age": 41, "born": "1985-03-04", "active": True}},
        {"type": "Company", "name": "Acme", "properties": {"founded": "2001-02-03"}},
    ],
    "relations": [
        {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme", "properties": {"since": 2020}},
        {"from_entity": "person:bob", "type": "KNOWS", "to_entity": "ghost:x"},
    ],
}
SCHEMA = {
    "entities": [
        {"name": "Agent", "properties": [{"name": "born", "type": "string"}]},
        {"name": "Person", "parent": "Agent", "properties": [{"name": "age", "type": "float"}]},
        {"name": "Org"},
    ],
    "relations": [{"type": "WORKS_AT", "from": {"types": ["Agent"]}, "to": {"types": ["Org"]}}],
}


def spec(name, type, required=False):
    """Build a suggested property spec as the schema dumps it.

    @param name (str): the property name.
    @param type (str): the property type.
    @param required (bool): whether every item holds it.
    @return (dict): the property spec.
    """
    return {"name": name, "type": type, "required": required, "description": None}


def brief(schema):
    """Reduce a dumped schema to entity properties and relation endpoints.

    @param schema (dict): the dumped schema.
    @return (dict): each entity type's properties and each relation type's endpoints and properties.
    """
    return {
        "entities": {e["name"]: e["properties"] for e in schema["entities"]},
        "relations": {r["type"]: (r["from"]["types"], r["to"]["types"], r["properties"]) for r in schema["relations"]},
    }


def stored(prefix, **kwargs):
    """Insert the facts, with a placeholder for ghost:x, into a fresh namespace.

    @param prefix (str): the namespace prefix.
    @param kwargs (Any): graph options.
    @return (SelfGraph): the graph.
    """
    g = fresh_graph(prefix, **kwargs)
    run(g.insert.facts(FACTS, placeholders=True))
    return g


def test_suggests_types_properties_and_endpoints_from_stored_data():
    g = stored("suggest")
    schema = run(g.suggest_schema())
    assert brief(schema.model_dump(by_alias=True)) == {
        "entities": {
            "Company": [spec("founded", "datetime", True)],
            "Person": [
                spec("active", "boolean"),
                spec("age", "float", True),
                spec("born", "string", True),
                spec("tags", "json"),
            ],
        },
        "relations": {
            "KNOWS": (["Person"], [], []),
            "WORKS_AT": (["Person"], ["Company"], [spec("since", "integer", True)]),
        },
    }
    assert brief(run(g.suggest_schema(min_count=2)).model_dump(by_alias=True)) == {
        "entities": {"Person": [spec("age", "float", True), spec("born", "string", True)]},
        "relations": {},
    }
    checked = SelfGraph(store=g.store, namespace=g.namespace, schema=schema, schema_mode="strict")
    assert run(checked.insert.facts(FACTS)).warnings == []


def test_only_a_full_date_suggests_datetime():
    g = fresh_graph("suggest-dates")
    store = {"type": "Store", "name": "C", "properties": {"zip": "1234", "floor": "2021-06", "opened": "2021-06-01"}}
    moved = {"from_entity": "store:c", "type": "IN", "to_entity": "mall:x", "event_time": "2021-06"}
    rel = run(g.insert.facts({"entities": [store], "relations": [moved]}, placeholders=True)).relations[0]
    assert rel.event_time == datetime(2021, 6, 1, tzinfo=timezone.utc)
    schema = run(g.suggest_schema())
    assert brief(schema.model_dump(by_alias=True))["entities"] == {
        "Store": [spec("floor", "string", True), spec("opened", "datetime", True), spec("zip", "string", True)]
    }
    checked = SelfGraph(store=g.store, namespace=g.namespace, schema=schema, schema_mode="strict")
    store["properties"] = {"zip": "12345", "floor": "3", "opened": "2021-06-01T09:00:00Z"}
    assert run(checked.insert.facts({"entities": [store]})).warnings == []
    store["properties"] = {"opened": "2021-06"}
    assert run(checked.insert.facts({"entities": [store]})).warnings == []
    store["properties"] = {"opened": "June 2021"}
    with pytest.raises(ValidationError, match="property 'opened' should be datetime"):
        run(checked.insert.facts({"entities": [store]}))


def test_extend_returns_only_what_the_schema_does_not_declare():
    g = stored("suggest-extend", schema=SCHEMA)
    assert brief(run(g.suggest_schema(extend=True)).model_dump(by_alias=True)) == {
        "entities": {
            "Company": [spec("founded", "datetime", True)],
            "Person": [spec("active", "boolean"), spec("tags", "json")],
        },
        "relations": {
            "KNOWS": (["Person"], [], []),
            "WORKS_AT": ([], ["Company"], [spec("since", "integer", True)]),
        },
    }
    bare = fresh_graph("suggest-none")
    with pytest.raises(ValidationError, match="extend needs a graph schema") as caught:
        run(bare.suggest_schema(extend=True))
    assert caught.value.code == "schema_required"
    with pytest.raises(ValidationError, match="min_count must be >= 1, got 0"):
        run(bare.suggest_schema(min_count=0))


def test_counts_back_each_suggested_type_property_and_endpoint():
    g = stored("suggest-counts", schema=SCHEMA)
    found = run(g.suggest_schema(counts=True))
    assert found.draft == run(g.suggest_schema())
    assert found.counts.model_dump() == {
        "entities": {
            "Company": {"count": 1, "properties": {"founded": 1}},
            "Person": {"count": 3, "properties": {"active": 1, "age": 3, "born": 3, "tags": 1}},
        },
        "relations": {
            "KNOWS": {"count": 1, "from_types": {"Person": 1}, "to_types": {}, "properties": {}},
            "WORKS_AT": {
                "count": 1,
                "from_types": {"Person": 1},
                "to_types": {"Company": 1},
                "properties": {"since": 1},
            },
        },
    }
    missing = run(g.suggest_schema(extend=True, counts=True))
    assert missing.draft == run(g.suggest_schema(extend=True))
    assert missing.counts.entities["Person"].model_dump() == {"count": 3, "properties": {"active": 1, "tags": 1}}
    assert missing.counts.relations["WORKS_AT"].from_types == {}


def test_cli_prints_the_suggestion_or_a_neo4j_graph_schema(capsys):
    g = stored("suggest-cli", schema=SCHEMA)
    out = cli(g, ["schema", "suggest", "--extend", "--min-count", "1"], capsys)
    assert [e["name"] for e in out["entities"]] == ["Company", "Person"]
    neo = cli(g, ["schema", "suggest", "--format", "neo4j"], capsys)
    assert [t["label"] for t in neo["node_types"]] == ["Company", "Person"]
    assert ["Person", "WORKS_AT", "Company"] in neo["patterns"]
    counted = cli(g, ["schema", "suggest", "--counts", "--format", "neo4j"], capsys)
    assert counted["draft"] == neo
    assert counted["counts"]["entities"]["Company"] == {"count": 1, "properties": {"founded": 1}}


@pytest.mark.skipif(importlib.util.find_spec("mcp") is None, reason="mcp is not installed")
def test_mcp_suggest_schema_is_a_read_only_tool():
    with mcp_session(prefix="suggest-mcp") as srv:
        run(srv.insert_facts(FACTS, placeholders=True))
        out = run(srv.suggest_schema(min_count=2))
        assert [e["name"] for e in out["entities"]] == ["Person"]
        assert run(srv.suggest_schema(format="neo4j"))["node_types"][0]["label"] == "Company"
        counted = run(srv.suggest_schema(min_count=2, counts=True))
        assert counted == {
            "draft": out,
            "counts": {"entities": {"Person": {"count": 3, "properties": {"age": 3, "born": 3}}}, "relations": {}},
        }
        listed = {t.name: t for t in run(srv.build_server().list_tools())}
        assert listed["suggest_schema"].annotations.model_dump(by_alias=True)["readOnlyHint"] is True
