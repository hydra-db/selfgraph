import json

import pytest
from helpers import WORKS_AT_SPEC, cli, fresh_graph, instant, run, utc, works_at

from selfgraph import SelfGraph, SQLiteStore, ValidationError, relation_id
from selfgraph._serde import (
    L_CHUNK,
    L_ENTITY,
    L_EVIDENCE,
    L_MERGE,
    L_SCHEMA,
    L_SOURCE,
    L_SOURCE_VERSION,
    L_TOMBSTONE,
    LABELS,
)
from selfgraph.cli import main
from selfgraph.runtime import to_jsonable

ANN_ACME = relation_id("person:ann", "WORKS_AT", "company:acme")
ANN_GLOBEX = relation_id("person:ann", "WORKS_AT", "company:globex")
ENTITIES = [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}]


def _graph():
    return fresh_graph("snapshot", schema=WORKS_AT_SPEC, contradiction="supersede")


def _filled(g=None):
    g = g or _graph()
    facts = {"entities": ENTITIES, "relations": [works_at("acme", 2020)]}
    run(g.insert.text("Ann works at Acme since 2020.", source_id="cv", facts=facts))
    more = [{"type": "Company", "name": "Globex"}, {"type": "Person", "name": "Annie"}]
    run(g.insert.facts({"entities": more, "relations": [works_at("globex", 2021)]}))
    run(g.entities.merge("person:ann", "person:annie"))
    return g, instant()


def _view(g, held):
    def ids(**at):
        return sorted(r.id for r in run(g.retrieve("Ann", **at)).subgraph.relations)

    return {
        "hits": [(hit.kind, hit.id) for hit in run(g.search("Ann Acme")).hits],
        "as_of": ids(as_of=utc(2020, 6)),
        "known_at": ids(known_at=held),
        "versions": to_jsonable(run(g.relations.versions(ANN_ACME))),
        "merges": to_jsonable(run(g.entities.merges("person:ann")).items),
    }


def test_snapshot_restores_sources_passages_versions_merges_and_timestamps():
    g, held = _filled()
    rows = run(g.export_snapshot())
    back = _graph()
    assert run(back.import_snapshot(rows)) == {"nodes": len(rows) - 1 - 4 - 1, "edges": 4}
    again = run(back.export_snapshot())
    assert again[0] == {"kind": "snapshot", "version": 1, "namespace": back.namespace}
    assert again[1:] == rows[1:]
    view = _view(back, held)
    assert view == _view(g, held)
    assert ("passage", f"{run(g.relations.evidence(ANN_ACME)).items[0].source_version}:chunk:0") in view["hits"]
    assert view["as_of"] == [ANN_ACME]
    assert view["known_at"] == [ANN_GLOBEX]
    assert [v.invalidated_at for v in run(back.relations.versions(ANN_ACME))] == [utc(2021)]
    assert view["merges"][0]["absorbed_id"] == "person:annie"


def test_import_snapshot_needs_an_empty_namespace_and_valid_rows():
    g, _ = _filled()
    rows = run(g.export_snapshot())
    with pytest.raises(ValidationError, match="it already holds data") as err:
        run(g.import_snapshot(rows))
    assert (err.value.code, err.value.field) == ("invalid_argument", "namespace")
    bad = [
        ({"rows": rows}, "snapshot must be a list of rows, got object"),
        ([], "snapshot row 0 must be a header with kind 'snapshot' and version 1"),
        ([{**rows[0], "version": 2}], "snapshot row 0 must be a header"),
        ([rows[0], {**rows[1], "label": "Nope"}], "snapshot row 1 is not a valid node or edge row"),
        ([rows[0], {**rows[-1], "from_id": None}], "snapshot row 1 is not a valid node or edge row"),
    ]
    for given, message in bad:
        with pytest.raises(ValidationError, match=message) as err:
            run(_graph().import_snapshot(given))
        assert err.value.field == "snapshot"


def test_import_snapshot_rejects_an_edge_whose_endpoint_is_not_a_node_row():
    g = _graph()
    run(g.insert.facts({"entities": ENTITIES, "relations": [works_at("acme", 2020)]}))
    rows = run(g.export_snapshot())
    kept = [r for r in rows if not (r["kind"] == "node" and r["props"]["id"] == "company:acme")]
    edge = next(i for i, r in enumerate(kept) if r["kind"] == "edge" and r["to_id"] == "company:acme")
    with pytest.raises(ValidationError) as err:
        run(_graph().import_snapshot(kept))
    assert (str(err.value), err.value.code, err.value.field) == (
        f"snapshot row {edge} is an edge whose to node Entity 'company:acme' is not a node row in the snapshot",
        "invalid_argument",
        "snapshot",
    )


def test_cli_exports_snapshot_jsonl_that_import_snapshot_restores(capsys, tmp_path):
    g, _ = _filled()
    rows = run(g.export_snapshot())
    from selfgraph.cli import build_parser, dispatch

    run(dispatch(g, build_parser().parse_args(["export", "snapshot"])))
    assert [json.loads(line) for line in capsys.readouterr().out.splitlines()] == rows
    path = str(tmp_path / "graph.jsonl")
    counts = {"nodes": len(rows) - 5, "edges": 4}
    assert cli(g, ["export", "snapshot", path], capsys) == {"file": path, **counts}
    back = _graph()
    assert cli(back, ["import", "snapshot", path], capsys) == {"file": path, **counts, "nodes": len(rows) - 6}
    assert run(back.export_snapshot())[1:] == rows[1:]


async def _stored(store, ns):
    """Count the nodes of each label and the edges of each label pair the store holds for a namespace.

    @param store (Any): the graph store.
    @param ns (str): namespace.
    @return (dict[str, int]): the nonzero counts by label or label pair.
    """
    counts = {label: (await store.count_nodes_by_ns(label)).get(ns, 0) for label in LABELS}
    for a in LABELS:
        for b in LABELS:
            counts[f"{a}->{b}"] = (await store.count_edges_by_ns(a, b)).get(ns, 0)
    return {key: n for key, n in counts.items() if n}


def test_drop_namespace_deletes_a_populated_graph_and_leaves_other_namespaces(capsys):
    g, since = _filled()
    kept, _ = _filled()
    run(g.entities.delete("company:globex"))
    held = run(_stored(g.store, g.namespace))
    labels = {L_ENTITY, L_SOURCE, L_SOURCE_VERSION, L_CHUNK, L_EVIDENCE, L_MERGE, L_TOMBSTONE, L_SCHEMA}
    assert labels | {f"{L_ENTITY}->{L_ENTITY}"} <= held.keys()
    assert run(g.diff(since)).entities_deleted
    other = (run(kept.export_snapshot()), run(_stored(kept.store, kept.namespace)))
    rows = run(g.export_snapshot())
    nodes = sum(row["kind"] == "node" for row in rows)
    assert run(g.drop_namespace()) == {"nodes": nodes}
    assert run(_stored(g.store, g.namespace)) == {}
    assert run(g.export_snapshot())[1:] == []
    assert run(g.diff(since)).entities_deleted == []
    assert (run(kept.export_snapshot()), run(_stored(kept.store, kept.namespace))) == other
    assert [n.namespace for n in run(g.namespaces()) if n.namespace in (g.namespace, kept.namespace)] == [
        kept.namespace
    ]
    run(g.import_snapshot(rows))
    assert run(g.export_snapshot()) == rows
    assert cli(g, ["drop-namespace", "--yes"], capsys) == {"namespace": g.namespace, "nodes": nodes}
    assert run(_stored(g.store, g.namespace)) == {}
    run(g.insert.facts({"entities": ENTITIES}))
    assert run(_stored(g.store, g.namespace)) == {L_ENTITY: 2, L_SCHEMA: 1}
    from selfgraph.cli import build_parser

    with pytest.raises(ValidationError, match="^the following arguments are required: --yes$"):
        build_parser().parse_args(["drop-namespace"])


def test_migrate_copies_a_kuzu_graph_with_its_history_into_a_new_sqlite_file(capsys, monkeypatch, tmp_path):
    from selfgraph import KuzuStore

    pytest.importorskip("kuzu")
    kuzu, target = str(tmp_path / "graph.kuzu"), str(tmp_path / "graph.sqlite")
    spec = {"schema": WORKS_AT_SPEC, "contradiction": "supersede"}
    g, held = _filled(SelfGraph(store=KuzuStore(kuzu), namespace="team", **spec))
    before = _view(g, held)
    other = SelfGraph(store=KuzuStore(kuzu), namespace="other")
    run(other.insert.facts({"entities": ENTITIES}))
    run(other.close())
    run(g.close())
    assert main(["migrate", "--from", kuzu, "--to", target]) == 0
    copied = json.loads(capsys.readouterr().out)
    assert (copied["from"], copied["to"]) == (kuzu, target)
    assert [(n["namespace"], n["edges"]) for n in copied["namespaces"]] == [("other", 0), ("team", 4)]
    back = SelfGraph(store=SQLiteStore(target), namespace="team", **spec)
    assert _view(back, held) == before
    run(back.close())
    assert main(["migrate", "--from", kuzu, "--to", target]) == 2
    err = capsys.readouterr().err
    assert f"cannot migrate into {target!r}: it already holds data" in err and "field: to" in err
    monkeypatch.setenv("SELFGRAPH_URI", kuzu)
    assert main(["--uri", kuzu, "migrate", "--from", kuzu, "--to", str(tmp_path / "again.sqlite")]) == 0
    assert json.loads(capsys.readouterr().out)["to"] == str(tmp_path / "again.sqlite")
    missing = str(tmp_path / "none.kuzu")
    fresh = str(tmp_path / "fresh.sqlite")
    assert main(["migrate", "--from", missing, "--to", fresh]) == 2
    assert f"there is no Kuzu graph at {missing!r}" in capsys.readouterr().err
    assert not (tmp_path / "fresh.sqlite").exists()


def test_migrate_into_an_empty_sqlite_file_leaves_it_empty_when_the_copy_fails(capsys, monkeypatch, tmp_path):
    from selfgraph import KuzuStore

    pytest.importorskip("kuzu")
    kuzu, target = str(tmp_path / "graph.kuzu"), str(tmp_path / "graph.sqlite")
    for ns in ("one", "two"):
        g = SelfGraph(store=KuzuStore(kuzu), namespace=ns)
        run(g.insert.facts({"entities": ENTITIES}))
        run(g.close())
    ready = SelfGraph(store=SQLiteStore(target))
    run(ready.initialize())
    run(ready.close())
    real = SelfGraph.import_snapshot

    async def fail_on_two(self, rows):
        if self.namespace == "two":
            raise RuntimeError("disk full")
        return await real(self, rows)

    monkeypatch.setattr(SelfGraph, "import_snapshot", fail_on_two)
    assert main(["migrate", "--from", kuzu, "--to", target]) == 1
    assert "RuntimeError: disk full" in capsys.readouterr().err
    monkeypatch.undo()
    empty = SelfGraph(store=SQLiteStore(target))
    assert run(empty.namespaces()) == []
    run(empty.close())
    assert sorted(p.name for p in tmp_path.iterdir() if p.name.startswith("graph.sqlite")) == ["graph.sqlite"]
    assert main(["migrate", "--from", kuzu, "--to", target]) == 0
    assert [n["namespace"] for n in json.loads(capsys.readouterr().out)["namespaces"]] == ["one", "two"]
