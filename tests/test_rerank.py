import math

import pytest
from helpers import fresh_graph, run

from selfgraph import ValidationError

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
