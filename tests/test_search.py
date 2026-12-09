import json
from datetime import datetime, timezone
from pathlib import Path

import pytest
from helpers import fresh_graph, json_file, kuzu_main, mcp_session, run

from selfgraph import ValidationError, ids

SIGNATURE = {"signature": "def chargeCard(card)", "path": "billing/cards.py"}
CODE = [
    {"id": "function:billing.chargecard", "type": "Function", "name": "chargeCard", "properties": SIGNATURE},
    {"id": "function:billing.charge_card", "type": "Function", "name": "charge_card"},
    {"id": "file:billing", "type": "File", "name": "billing/cards.py"},
]


class Reranker:
    async def score(self, query, texts):
        return [len(t) for t in texts]


def code_graph(**kwargs):
    g = fresh_graph("search", **kwargs)
    run(g.insert.facts({"entities": CODE}))
    for source in ("note", "copy"):
        run(g.insert.text("Ann charges every card on Monday.", source_id=source))
    return g


def hits(result):
    return [(h.kind, h.id, h.matched) for h in result.hits]


def test_cli_and_mcp_search_print_the_hits(tmp_path, capsys):
    assert kuzu_main(tmp_path, "insert", "facts", json_file(tmp_path, "code.json", {"entities": CODE})) == 0
    capsys.readouterr()
    assert kuzu_main(tmp_path, "search", "charge", "card", "--kind", "entity", "--type", "Function", "--k", "1") == 0
    assert [(h["id"], h["passage"]) for h in json.loads(capsys.readouterr().out)["hits"]] == [
        ("function:billing.charge_card", None)
    ]
    with mcp_session("search") as srv:
        run(srv.insert_facts({"entities": CODE}))
        out = run(srv.search("chargeCard", kinds=["entity"], k=1))
    assert [h["id"] for h in out["hits"]] == ["function:billing.chargecard"]


def test_search_folds_accents_and_finds_cjk_words():
    g = fresh_graph("search")
    none = {"entities": [], "relations": []}
    run(g.insert.text("José works at Café Münster in Zürich.", source_id="fr", facts=none))
    run(g.insert.text("安妮在阿克米公司工作。他们生产火箭。", source_id="zh", facts=none))
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Bob Café"}]}))
    for query in ("cafe", "Café", "CAFE"):
        assert [(h.kind, h.matched) for h in run(g.search(query)).hits] == [("entity", ["cafe"]), ("passage", ["cafe"])]
    for query in ("jose", "zurich", "火箭", "安妮"):
        assert [h.kind for h in run(g.search(query)).hits] == ["passage"]
    run(g.insert.facts({"entities": [{"type": "Drink", "name": "Thé"}]}))
    assert [h.id for h in run(g.search("thé")).hits] == ["drink:thé"]
    run(g.insert.text("Мой дом.", source_id="ru", facts=none))
    assert [h.kind for h in run(g.search("мой")).hits] == ["passage"]
    assert run(g.search("мои")).hits == []


def test_search_ranks_entities_and_passages_with_code_aware_words():
    g = code_graph()
    found = run(g.search("charge card", types=["function", "File"]))
    assert found.tiers == {"seeds": "bm25", "rerank": "off"}
    entities = [("entity", "function:billing.charge_card", ["card", "charge"])]
    entities += [("entity", "function:billing.chargecard", ["card", "charge"]), ("entity", "file:billing", ["card"])]
    assert [h for h in hits(found) if h[0] == "entity"] == entities
    [passage] = [h for h in found.hits if h.kind == "passage"]
    assert (passage.entity, found.hits[0].passage, passage.matched) == (None, None, ["card", "charge"])
    assert passage.passage.text == "Ann charges every card on Monday."
    versions = {s: ids.source_version_id(s, ids.content_hash(passage.passage.text.encode())) for s in ("note", "copy")}
    assert (
        passage.id
        == min(ids.chunk_id(sv, 0) for sv in versions.values())
        == f"{passage.passage.source_version}:chunk:0"
    )
    assert versions[passage.passage.source_id] == passage.passage.source_version
    assert [h.score for h in found.hits] == sorted((h.score for h in found.hits), reverse=True)
    assert hits(run(g.search("chargeCard", kinds=["entity"])))[:2] == [
        ("entity", "function:billing.chargecard", ["card", "charge", "chargecard"]),
        ("entity", "function:billing.charge_card", ["card", "charge"]),
    ]
    assert hits(run(g.search("cards.py", types=["function"], k=1))) == [
        ("entity", "function:billing.chargecard", ["cards", "py"])
    ]
    assert [h.kind for h in run(g.search("charge card", kinds=["passage"])).hits] == ["passage"]


def test_search_reranks_the_hits_on_one_scale():
    g = code_graph(reranker=Reranker())
    custom = run(g.search("charge card"))
    assert (custom.tiers["rerank"], custom.hits[0].id) == ("custom", "function:billing.chargecard")
    off, lexical = (run(g.search("Monday charges", rerank=tier)) for tier in ("off", "lexical"))
    assert lexical.tiers == {"seeds": "bm25", "rerank": "lexical"}
    assert sorted(h.id for h in lexical.hits) == sorted(h.id for h in off.hits)
    assert [h.score for h in lexical.hits] == sorted((h.score for h in lexical.hits), reverse=True)
    assert {h.id: h.score for h in lexical.hits} != {h.id: h.score for h in off.hits}


def test_search_reads_the_graph_as_of_a_time_and_skips_replaced_passages():
    g = fresh_graph("search")
    run(g.insert.text("Ann paints murals.", source_id="note"))
    before = datetime.now(timezone.utc)
    run(g.insert.text("Ann paints portraits.", source_id="note", replace_source=True))
    run(g.insert.facts({"entities": [{"type": "Style", "name": "Mural Painting"}]}))
    assert [h.passage.text for h in run(g.search("paints", kinds=["passage"])).hits] == ["Ann paints portraits."]
    then = run(g.search("murals", known_at=before))
    assert [h.passage.text for h in then.hits if h.passage] == ["Ann paints murals."]
    assert "style:mural-painting" not in [h.id for h in then.hits]
    assert "style:mural-painting" in [h.id for h in run(g.search("murals")).hits]


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({"query": " "}, "query cannot be empty"),
        ({"query": "a", "kinds": []}, "kinds must name at least one kind"),
        ({"query": "a", "kinds": ["edge"]}, "kinds must be entity or passage, got 'edge'"),
        ({"query": "a", "types": []}, "types must name at least one type"),
        ({"query": "a", "k": 0}, "k must be >= 1, got 0"),
    ],
)
def test_search_validates_its_arguments(kwargs, message):
    with pytest.raises(ValidationError, match=message):
        run(fresh_graph("search").search(**kwargs))


def test_possessive_query_ranks_the_name_above_a_contraction_fragment():
    g = fresh_graph("search")
    run(g.insert.text("Ann owns the ledger.", source_id="owner"))
    run(g.insert.text("S S S S.", source_id="noise"))
    found = run(g.search("Ann's", kinds=["passage"]))
    assert [h.passage.text for h in found.hits] == ["Ann owns the ledger."]
    assert found.hits[0].matched == ["ann"]
    run(g.insert.text("Ca owns the backup.", source_id="negative-noise"))
    assert run(g.search("can’t", kinds=["passage"])).hits == []
    run(g.insert.facts({"entities": [{"type": "Letter", "name": "S"}]}))
    assert "letter:s" not in [h.id for h in run(g.search("Ann’s", kinds=["entity"])).hits]


def test_digit_and_acronym_code_parts_rank_the_specific_passage_first():
    g = fresh_graph("search")
    for source, text in [("generic", "parser parser."), ("specific", "HTTP2Parser handles requests.")]:
        run(g.insert.text(text, source_id=source))
    found = run(g.search("http parser", kinds=["passage"]))
    assert found.hits[0].passage.source_id == "specific"
    assert found.hits[0].matched == ["http", "parser"]


def test_duplicate_source_copies_do_not_change_passage_scores_or_order():
    g = fresh_graph("search")
    run(g.insert.text("quartz routing", source_id="routing"))
    run(g.insert.text("quartz", source_id="mineral"))
    before = run(g.search("quartz routing", kinds=["passage"]))
    for i in range(4):
        run(g.insert.text("quartz routing", source_id=f"copy-{i}"))
    after = run(g.search("quartz routing", kinds=["passage"]))
    assert [(h.passage.text, h.score) for h in after.hits] == [(h.passage.text, h.score) for h in before.hits]


def _agent_graph():
    """Load the agent benchmark schema and facts into a fresh superseding graph.

    @return (SelfGraph): the graph seeded with the agent benchmark fixture.
    """
    data = Path(__file__).resolve().parents[1] / "benchmarks" / "agent" / "data"
    g = fresh_graph("search", schema=json.loads((data / "schema.json").read_text()), contradiction="supersede")
    run(g.insert.facts(json.loads((data / "facts.json").read_text())))
    return g


def test_tuned_defaults_rank_the_causing_incident_above_generic_systems():
    """The retuned lexical constants keep the causing incident ahead of every generic system.

    One lexical constant pair cannot both hold inc-131 in the top two here and keep the Dockside dependency
    chain in q19 at budget 110: the two objectives sit on opposite sides of the length-normalization
    boundary. The constants favor q19 coverage, so inc-131 trades down while inc-114 still leads every
    system. See test_tuned_defaults_keep_the_q19_dependency_chain_at_budget.
    """
    found = run(_agent_graph().search("List every incident and the system that caused it.", kinds=["entity"], k=8))
    systems = [h.score for h in found.hits if h.id.startswith("system:")]
    assert found.hits[0].id == "incident:inc-114"
    assert all(found.hits[0].score > s for s in systems)


def test_tuned_defaults_keep_the_q19_dependency_chain_at_budget():
    """Budget 110 retains Dockside -[DEPENDS_ON]-> Atlas Gateway so the chain from Dockside to Keyring holds."""
    res = run(
        _agent_graph().retrieve(
            "If Keyring is unavailable, which systems are affected, directly or indirectly?",
            numbered=True,
            budget_tokens=110,
        )
    )
    assert "Dockside -[DEPENDS_ON]-> Atlas Gateway" in res.context


def test_corpus_statistics_count_each_section_identity():
    """Passages that share body text under different headings count as distinct corpus documents.

    Document frequency is keyed by the scored identity, section and text together. Two bodies that are
    identical under different headings therefore contribute two documents, where two true duplicates
    contribute one, so the matched passage's score differs between the two arrangements.
    """
    same = "# Keyring\n## Export pipeline\nnightly invoice job runs."
    other = "# Atlas\n## Export pipeline\nnightly invoice job runs."
    query = "keyring atlas export pipeline invoice"

    def score(docs):
        g = fresh_graph("search")
        for body, source in docs:
            run(g.insert.text(body, source_id=source, chunking="markdown"))
        return [h.score for h in run(g.search(query, kinds=["passage"])).hits]

    assert score([(same, "a"), (same, "b")]) != score([(same, "a"), (other, "b")])
