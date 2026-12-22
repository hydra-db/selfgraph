from helpers import fresh_graph, run

from selfgraph import Extraction, SelfGraph
from selfgraph.runtime import to_jsonable

SCHEMA = {
    "entities": [
        {"name": "Person", "properties": [{"name": "role", "required": True}]},
        {"name": "Company"},
    ],
    "relations": [{"type": "WORKS_AT", "from": {"types": ["Person"]}, "to": {"types": ["Company"]}}],
}


def test_empty_reads_explain_empty_graph_and_missing_matches():
    graph = fresh_graph("empty-reasons", level="light")
    assert run(graph.retrieve("nobody")).reason == "empty_graph"
    assert run(graph.search("nobody")).reason == "empty_graph"
    run(graph.entities.create("Ada", "Person"))
    assert run(graph.retrieve("unmatched")).reason == "no_seeds_matched"
    assert run(graph.search("unmatched")).reason == "no_matches"
    assert run(graph.retrieve("Ada")).reason is None
    assert run(graph.search("Ada")).reason is None


def test_an_empty_namespace_names_one_that_differs_only_by_case_or_separators():
    held = fresh_graph("Proj.A")
    run(held.entities.create("Ada", "Person"))
    empty = SelfGraph(store=held.store, namespace=held.namespace.lower().replace(".", " "))
    assert [i.model_dump() for i in run(empty.readiness()).lint] == [
        {"code": "similar_namespace", "count": 1, "sample": [held.namespace]}
    ]
    result = run(empty.retrieve("Ada"))
    assert (result.reason, to_jsonable(result)["similar"]) == ("empty_graph", [held.namespace])
    assert "similar" not in to_jsonable(run(held.retrieve("nobody")))
    assert "similar_namespace" not in [i.code for i in run(held.readiness()).lint]


def test_tiers_report_fallbacks_and_custom_extractors(monkeypatch):
    monkeypatch.setattr("selfgraph.extraction.basic._nlp", lambda: None)
    graph = fresh_graph("fallback-tiers", extraction="spacy")
    assert graph.tiers["extraction"] == "regex"
    assert graph.tiers["seeds"] == "bm25"
    assert run(graph.insert.text("Ada builds Engines.")).tiers["extraction"] == "regex"
    assert run(graph.retrieve("Ada")).tiers["seeds"] == graph.tiers["seeds"]

    class Extractor:
        tier = "claimed"

        async def extract(self, document):
            return Extraction()

    custom = fresh_graph("custom-tiers", extractor=Extractor(), extraction="regex")
    assert custom.tiers["extraction"] == "custom"
    assert run(custom.insert.text("Ada builds Engines.")).tiers["extraction"] == "custom"
