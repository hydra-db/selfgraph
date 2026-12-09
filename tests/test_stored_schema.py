import json
import logging

from helpers import kuzu_main, make_store, new_graph, run, unique_ns

from selfgraph import Schema, SelfGraph

SCHEMA = {
    "entities": [{"name": "Person"}, {"name": "Company", "aliases": ["org"]}],
    "relations": [{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}}],
}
OTHER = {"entities": [{"name": "Person"}, {"name": "Company"}, {"name": "City"}]}


def _ids(g: SelfGraph) -> list[str]:
    return sorted(e.id for e in run(g.entities.list()).items)


def test_a_graph_without_a_schema_loads_the_stored_one():
    ns = unique_ns("stored-schema")
    a = new_graph(namespace=ns, schema=SCHEMA)
    run(
        a.insert.facts(
            {
                "entities": [{"type": "Person", "name": "Ann"}, {"type": "org", "name": "Acme"}],
                "relations": [{"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}],
            }
        )
    )
    b = new_graph(namespace=ns)
    assert b.schema == a.schema
    result = run(
        b.insert.facts(
            {
                "entities": [{"type": "org", "name": "Acme"}, {"type": "Company", "name": "Globex"}],
                "relations": [{"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:globex"}],
            }
        )
    )
    assert _ids(b) == ["company:acme", "company:globex", "person:ann"]
    assert [w.code for w in result.warnings] == ["contradiction"]


def test_a_different_schema_warns_and_replaces_the_stored_one_on_write(caplog):
    ns = unique_ns("stored-schema")
    run(new_graph(namespace=ns, schema=SCHEMA).entities.create("Ann", "Person"))
    with caplog.at_level(logging.WARNING, logger="selfgraph"):
        other = new_graph(namespace=ns, schema=OTHER)
    message = (
        f"namespace {ns!r} stores a different schema; this graph uses the one passed and stores it on its next write"
    )
    assert message in [r.getMessage() for r in caplog.records]
    assert new_graph(namespace=ns).schema == Schema.model_validate(SCHEMA)
    run(other.entities.create("Paris", "City"))
    assert new_graph(namespace=ns).schema == other.schema


def test_reads_store_no_schema():
    ns = unique_ns("stored-schema")
    graph = SelfGraph(make_store(), namespace=ns, schema=SCHEMA)
    assert run(graph.entities.list()).items == []
    assert new_graph(namespace=ns).schema is None
    run(graph.entities.create("Ann", "Person"))
    assert new_graph(namespace=ns).schema == graph.schema


def test_cli_schema_prints_and_exports_the_stored_schema(capsys, tmp_path):
    assert (
        kuzu_main(tmp_path, "--schema", json.dumps(SCHEMA), "entity", "create", "--name", "Ann", "--type", "Person")
        == 0
    )
    capsys.readouterr()
    assert kuzu_main(tmp_path, "schema") == 0
    assert Schema.model_validate(json.loads(capsys.readouterr().out)) == Schema.model_validate(SCHEMA)
    assert kuzu_main(tmp_path, "schema", "export") == 0
    assert [t["label"] for t in json.loads(capsys.readouterr().out)["node_types"]] == ["Person", "Company"]


def test_import_snapshot_restores_the_stored_schema_only_into_a_graph_without_one():
    source = new_graph(namespace=unique_ns("stored-schema"), schema=SCHEMA)
    run(source.entities.create("Ann", "Person"))
    rows = run(source.export_snapshot())
    nodes = sum(row["kind"] == "node" for row in rows)
    assert [row["label"] for row in rows if row.get("label") == "GraphSchema"] == ["GraphSchema"]
    bare = new_graph(namespace=unique_ns("stored-schema"))
    assert run(bare.import_snapshot(rows)) == {"nodes": nodes, "edges": 0}
    assert bare.schema == source.schema
    assert new_graph(namespace=bare.namespace).schema == source.schema
    other = new_graph(namespace=unique_ns("stored-schema"), schema=OTHER)
    assert run(other.import_snapshot(rows)) == {"nodes": nodes - 1, "edges": 0}
    assert new_graph(namespace=other.namespace).schema == other.schema
