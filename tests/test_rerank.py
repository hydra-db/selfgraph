import math

import pytest
from helpers import cli, fresh_graph, kuzu_main, mcp_session, run

from selfgraph import Extraction, ValidationError

LINKS = [("WORKS_AT", "company:acme"), ("LIVES_IN", "city:paris"), ("LIKES", "fruit:mango")]
PLACES = [("Person", "Ann"), ("Company", "Acme"), ("City", "Paris"), ("Fruit", "Mango")]
LEXICAL = [
    "GRAPH [unsourced] | Ann -[LIVES_IN]-> Paris",
    "GRAPH | Paris [City]",
    "GRAPH | Ann [Person]",
    "GRAPH [unsourced] | Ann -[WORKS_AT]-> Acme",
    "GRAPH [unsourced] | Ann -[LIKES]-> Mango",
    "GRAPH | Acme [Company]",
    "GRAPH | Mango [Fruit]",
]


NOTES = [
    "Ann leads the Paris office.",
    "Ann leads the Paris office now.",
    "Today Ann leads the Paris office.",
    "Ann joined from Oslo in May.",
]
VARIED = [NOTES[0], NOTES[3], NOTES[1], NOTES[2]]


class Judge:
    async def generate(self, *, system, user, output):
        return output()


class Embedder:
    def __init__(self):
        self.calls = []

    async def embed(self, texts):
        self.calls.append(list(texts))
        return [[t.lower().count("mango"), 1.0] for t in texts]


class Reranker:
    def __init__(self, scores=None):
        self.scores = scores

    async def score(self, query, texts):
        return self.scores if self.scores is not None else [len(t) for t in texts]


class NoEntities:
    async def extract(self, document):
        return Extraction()


def notes(g):
    for i, text in enumerate(NOTES):
        run(g.insert.text(text, source_id=f"note{i}"))
    return g


def places(**kwargs):
    g = fresh_graph("rerank", **kwargs)
    run(g.insert.facts({"entities": [{"type": t, "name": n} for t, n in PLACES]}))
    run(g.insert.facts({"relations": [{"from_entity": "person:ann", "type": t, "to_entity": e} for t, e in LINKS]}))
    return g


def test_levels_pick_the_rerank_tier_and_the_cap_lowers_it():
    assert fresh_graph("rerank", level="light").tiers["rerank"] == "off"
    assert fresh_graph("rerank", level="max", llm=Judge()).tiers["rerank"] == "lexical"
    assert fresh_graph("rerank", level="max", llm=Judge(), embedder=Embedder()).tiers["rerank"] == "embeddings"
    capped = fresh_graph("rerank", max_tier="balanced", embedder=Embedder(), rerank="embeddings")
    assert capped.tiers["rerank"] == "lexical"
    assert fresh_graph("rerank", reranker=Reranker()).tiers["rerank"] == "custom"
    assert fresh_graph("rerank", reranker=Reranker(), rerank="lexical").tiers["rerank"] == "lexical"
    with pytest.raises(ValidationError, match="rerank 'embeddings' needs an embedder") as caught:
        fresh_graph("rerank", rerank="embeddings")
    assert caught.value.code == "embedder_required"
    with pytest.raises(ValidationError, match="reranker must have a score method, got object"):
        fresh_graph("rerank", reranker=object())
    with pytest.raises(ValidationError, match="rerank must be one of off, lexical, embeddings, got 'best'"):
        run(fresh_graph("rerank").retrieve("Ann", rerank="best"))


def test_numbers_and_evidence_follow_the_reranked_order():
    cited = run(places().retrieve("Ann Paris", rerank="lexical", numbered=True))
    assert [e.n for e in cited.evidence] == list(range(1, len(LEXICAL) + 1))
    assert [e.text for e in cited.evidence] == [line.partition(" | ")[2] for line in LEXICAL]
    assert cited.context.splitlines()[:2] == [
        "GRAPH [unsourced] #1 | Ann -[LIVES_IN]-> Paris",
        "GRAPH #2 | Paris [City]",
    ]
    assert (cited.evidence[1].kind, cited.evidence[1].id) == ("entity", "city:paris")


def test_lexical_reranks_the_context_before_the_budget_and_keeps_the_subgraph():
    g = places()
    off = run(g.retrieve("Ann Paris"))
    ranked = run(g.retrieve("Ann Paris", rerank="lexical"))
    assert ranked.tiers["rerank"] == "lexical"
    assert ranked.context.splitlines() == LEXICAL
    assert sorted(off.context.splitlines()) == sorted(LEXICAL)
    assert (ranked.seeds, ranked.subgraph) == (off.seeds, off.subgraph)
    tight = run(g.retrieve("Ann Paris", rerank="lexical", budget_tokens=22)).context.splitlines()
    assert tight == LEXICAL[: len(tight)]
    assert "GRAPH | Paris [City]" in tight
    assert "GRAPH | Paris [City]" not in run(g.retrieve("Ann Paris", budget_tokens=22)).context


def test_lexical_rerank_does_not_score_the_entity_type_label():
    g = fresh_graph("rerank-type")
    firms = [f"Firm{i}" for i in range(6)]
    entities = [{"type": "Person", "name": "Ann"}, *({"type": "Company", "name": n} for n in ["Acme", *firms])]
    links = [("WORKS_AT", "Acme"), *(("VISITED", n) for n in firms)]
    relations = [{"from_entity": "person:ann", "type": t, "to_entity": f"company:{n.lower()}"} for t, n in links]
    run(g.insert.facts({"entities": entities, "relations": relations}))
    context = run(g.retrieve("which company employs Ann", rerank="lexical", budget_tokens=60)).context
    assert "Ann -[WORKS_AT]-> Acme" in context


@pytest.mark.parametrize("rerank", ["off", "lexical"])
def test_diversity_moves_repeated_records_down_before_the_budget(rerank):
    g = notes(fresh_graph("rerank", extractor=NoEntities(), rerank=rerank))
    plain = run(g.retrieve("Ann Paris office"))
    assert [r.text for r in plain.context_records] == NOTES
    varied = run(g.retrieve("Ann Paris office", diversity=0.8, numbered=True))
    assert [e.text for e in varied.evidence] == VARIED
    assert [e.n for e in varied.evidence] == [1, 2, 3, 4]
    assert varied.tiers == plain.tiers
    tight = [run(g.retrieve("Ann Paris office", budget_tokens=40, diversity=d)) for d in (0, 0.8)]
    assert [[r.text for r in found.context_records][:2] for found in tight] == [NOTES[:2], VARIED[:2]]
    assert all(len(found.context_records) < len(NOTES) for found in tight)


def test_context_records_carry_the_rerank_score_only_when_a_tier_ran():
    g = places(reranker=Reranker())
    ranked = run(g.retrieve("Ann", numbered=True)).context_records
    assert [r.score for r in ranked] == [float(len(r.text)) for r in ranked]
    for options in ({"rerank": "off"}, {"rerank": "off", "diversity": 0.5}):
        assert {r.score for r in run(g.retrieve("Ann", **options)).context_records} == {None}


def test_diversity_scales_reranker_scores_too_far_apart_to_subtract():
    g = notes(fresh_graph("rerank", extractor=NoEntities(), reranker=Reranker([1e308, 9e307, 8e307, -1e308])))
    assert [r.text for r in run(g.retrieve("Ann Paris office", diversity=0.8)).context_records] == VARIED


def test_diversity_reorders_graph_records_and_keeps_the_subgraph():
    g = places()
    plain = run(g.retrieve("Ann Paris", rerank="lexical"))
    varied = run(g.retrieve("Ann Paris", rerank="lexical", diversity=1))
    assert varied.context.splitlines()[:3] == [LEXICAL[0], LEXICAL[5], LEXICAL[6]]
    assert sorted(varied.context.splitlines()) == sorted(LEXICAL)
    assert (varied.seeds, varied.subgraph) == (plain.seeds, plain.subgraph)


@pytest.mark.parametrize(
    ("value", "problem"),
    [
        (1.5, "between 0 and 1, got 1.5"),
        (-0.1, "between 0 and 1, got -0.1"),
        (math.nan, "a finite number"),
        (True, "a number, got bool"),
    ],
)
def test_diversity_outside_zero_to_one_is_rejected(value, problem):
    with pytest.raises(ValidationError, match=f"diversity must be {problem}") as caught:
        run(fresh_graph("rerank").retrieve("Ann", diversity=value))
    assert caught.value.field == "diversity"


def test_cli_and_mcp_pass_diversity(capsys):
    g = notes(fresh_graph("rerank", extractor=NoEntities()))
    found = cli(g, ["retrieve", "Ann Paris office", "--diversity", "0.8"], capsys)
    assert [r["text"] for r in found["context_records"]] == VARIED
    with mcp_session("rerank") as srv:
        for i, text in enumerate(NOTES):
            run(srv.insert_text(text, source_id=f"note{i}"))
        found = run(srv.retrieve("Ann Paris office", diversity=0.8, include_subgraph=True))
        assert [r["text"] for r in found["context_records"] if r["kind"] == "passage"] == VARIED


def test_embeddings_and_a_custom_reranker_order_the_records():
    embedder = Embedder()
    g = places(embedder=embedder)
    order = [line.partition(" | ")[2] for line in run(g.retrieve("mango")).context.splitlines()]
    lines = run(g.retrieve("mango", rerank="embeddings")).context.splitlines()
    assert lines[:2] == ["GRAPH [unsourced] | Ann -[LIKES]-> Mango", "GRAPH | Mango [Fruit]"]
    assert embedder.calls == [["mango"], order]
    custom = run(places(reranker=Reranker()).retrieve("Ann")).context.splitlines()
    assert custom == sorted(custom, key=lambda line: -len(line.partition(" | ")[2]))
    with pytest.raises(ValidationError, match="reranker returned 1 scores for 7 records"):
        run(places(reranker=Reranker([1.0])).retrieve("Ann"))
    with pytest.raises(ValidationError, match="reranker scores must be finite numbers"):
        run(places(reranker=Reranker([math.nan] * 7)).retrieve("Ann"))


def test_cli_rerank_embeddings_points_at_the_sdk(tmp_path, capsys):
    assert kuzu_main(tmp_path, "retrieve", "--rerank", "embeddings", "Ada") == 2
    err = capsys.readouterr().err
    assert "rerank 'embeddings' needs an embedder: which only the SDK can take; use --rerank lexical here" in err


def test_lexical_retrieve_ranks_code_parts_above_a_partial_match():
    g = fresh_graph("rerank")
    run(g.insert.facts({"entities": [{"type": "Function", "name": n} for n in ("parser", "HTTP2Parser")]}))
    found = run(g.retrieve("http parser", rerank="lexical", numbered=True))
    assert found.evidence[0].text == "HTTP2Parser [Function]"
