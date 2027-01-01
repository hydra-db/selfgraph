import random

import pytest
from answerable_graphs import answer_reports, fill_graph
from helpers import SQLITE, fresh_graph, run

from selfgraph import _ops, retrieval


async def _no_index(graph, ns):
    return None


def test_check_answerable_index_matches_the_full_scan(monkeypatch):
    for trial in range(4):
        rng = random.Random(trial)
        g = fill_graph(rng, lambda schema: fresh_graph("ansindex", schema=schema))
        indexed = answer_reports(g, random.Random(trial))
        with monkeypatch.context() as m:
            m.setattr(retrieval, "_answer_index", _no_index)
            assert answer_reports(g, random.Random(trial)) == indexed
        run(g.close())


@pytest.mark.skipif(SQLITE, reason="the SQLite store reads an answer-key table of its own")
def test_check_answerable_reads_the_namespace_once_per_write(monkeypatch):
    g = fresh_graph("ansonce", resolver="exact")
    people = [{"name": f"Person {i}", "type": "Person"} for i in range(400)]
    knows = [
        {"from_entity": f"person:person-{i}", "type": "KNOWS", "to_entity": "company:acme"} for i in range(0, 400, 9)
    ]
    run(g.insert.facts({"entities": [*people, {"name": "Acme", "type": "Company"}], "relations": knows}))
    scans = []
    scan_nodes, scan_relations = _ops.scan_nodes, retrieval.scan_relations

    def nodes(runner, ns, label, *args, **kwargs):
        if label == "Entity":
            scans.append(label)
        return scan_nodes(runner, ns, label, *args, **kwargs)

    async def relations(*args, **kwargs):
        scans.append("Relation")
        return await scan_relations(*args, **kwargs)

    monkeypatch.setattr(_ops, "scan_nodes", nodes)
    monkeypatch.setattr(retrieval, "scan_relations", relations)
    assert run(g.check_answerable("Where does Zorblax work?")).verdict == "not_answerable"
    assert run(g.check_answerable("Does Person 9 know Acme?")).verdict == "answerable"
    assert run(g.check_answerable("Does Person 10 know Acme?")).verdict == "uncertain"
    assert scans == ["Entity", "Relation"]
    run(g.insert.facts({"entities": [{"name": "Zorblax", "type": "Person"}]}))
    assert run(g.check_answerable("Where does Zorblax work?")).verdict == "partial"
    assert scans == ["Entity", "Relation", "Entity", "Relation"]
    run(g.close())
