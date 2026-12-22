import pytest
from helpers import fresh_graph, run

from selfgraph import Provider, ValidationError, build_provider


class StubProvider:
    async def generate(self, *, system, user, output):
        fields = {"entities": [{"type": "Thing", "name": name} for name in ("Amber", "Birch")]}
        return output.model_validate({name: fields.get(name, []) for name in output.model_fields})

    async def embed(self, texts):
        return [[1.0] for _ in texts]

    async def rerank(self, query, texts):
        self.reranks = getattr(self, "reranks", 0) + 1
        return [1.0 if query == "signal" and "Birch" in text else 0.0 for text in texts]


@pytest.mark.parametrize(
    "options", [{"level": "max"}, {"seeds": "embeddings", "llm_tasks": {"rerank": {"enabled": True}}}]
)
@pytest.mark.parametrize("adapted", [False, True])
def test_one_provider_drives_extraction_embedding_seeds_and_reranking(adapted, options):
    stub = StubProvider()

    class Scorer:
        async def score(self, query, texts):
            return await stub.rerank(query, texts)

    provider = build_provider(stub, stub, Scorer()) if adapted else stub
    assert isinstance(provider, Provider)
    graph = fresh_graph("provider", provider=provider, **options)
    inserted = run(graph.insert.text("A note about two items."))
    assert sorted(entity.name for entity in inserted.entities) == ["Amber", "Birch"]
    found = run(graph.retrieve("signal", numbered=True))
    assert {seed.id for seed in found.seeds} == {"thing:amber", "thing:birch"}
    assert [item.id for item in found.evidence] == ["thing:birch", "thing:amber"]
    assert found.tiers["rerank"] == "custom"
    off = run(graph.retrieve("signal", rerank="off", numbered=True))
    assert [item.id for item in off.evidence] == ["thing:amber", "thing:birch"]


def test_provider_reports_missing_capability():
    with pytest.raises(ValidationError) as caught:
        fresh_graph("provider", provider=object())
    assert (caught.value.code, caught.value.field) == ("invalid_argument", "provider")
    assert str(caught.value) == "provider must have generate, embed, and rerank methods"


def test_provider_respects_the_cost_cap_and_specific_overrides(monkeypatch):
    monkeypatch.setattr("selfgraph.extraction.basic._nlp", lambda: None)
    stub = StubProvider()
    capped = fresh_graph("provider", provider=stub, level="max", max_tier="balanced")
    assert [capped.tiers[key] for key in ("extraction", "seeds", "rerank")] == ["regex", "bm25", "lexical"]
    graph = fresh_graph("provider", provider=stub, llm=stub, rerank="off", seeds="bm25")
    assert [graph.tiers[key] for key in ("extraction", "seeds", "rerank")] == ["llm", "bm25", "off"]


@pytest.mark.parametrize("options", [{}, {"level": "balanced"}, {"seeds": "embeddings"}])
def test_provider_does_not_switch_on_reranking(options):
    stub = StubProvider()
    graph = fresh_graph("provider", provider=stub, **options)
    run(graph.insert.text("A note about two items."))
    found = run(graph.retrieve("Amber"))
    assert (graph.tiers["rerank"], found.tiers["rerank"], getattr(stub, "reranks", 0)) == ("off", "off", 0)
