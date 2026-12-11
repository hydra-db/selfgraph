import heapq
import random

import pytest
from helpers import fresh_graph, run

from selfgraph import _ops
from selfgraph.retrieval import _index_scores, _live, _scan_seeds, _seed_index, _seed_rank, _tokens

WORDS = ["alpha", "beta", "gamma", "delta"]


def retired_graph(seed):
    rng = random.Random(seed)
    g = fresh_graph("live")
    entities = {}
    for doc in range(4):
        names = [f"{rng.choice(WORDS)} {rng.choice(WORDS)} d{doc} n{i}" for i in range(rng.randint(15, 30))]
        ids = [f"topic:{name.replace(' ', '-')}" for name in names]
        rels = [
            {"from_entity": a, "type": "REL", "to_entity": b}
            for a, b in zip(ids, ids[1:], strict=False)
            if rng.random() < 0.2
        ]
        facts = {"entities": [{"type": "Topic", "name": n} for n in names], "relations": rels}
        for entity in run(g.insert.text("alpha beta notes", source_id=f"d{doc}", facts=facts)).entities:
            entities[entity.id] = entity
        if rng.random() < 0.75:
            kept = {"entities": [{"type": "Topic", "name": n} for n in rng.sample(names, rng.randint(0, 4))]}
            run(g.insert.text("alpha", source_id=f"d{doc}", replace_source=True, facts=kept))
    return g, rng, list(entities.values())


async def old_live(g, scored, k):
    retired = await _ops.retired_entities(g.store, g.namespace, [e.id for e, _ in scored])
    return heapq.nsmallest(k, [pair for pair in scored if pair[0].id not in retired], key=_seed_rank)


def pairs(found):
    return [(e.id, s) for e, s in found]


@pytest.mark.parametrize("seed", range(3))
def test_live_keeps_the_same_top_k_as_judging_every_scored_entity(seed):
    g, rng, entities = retired_graph(seed)
    retired = run(_ops.retired_entities(g.store, g.namespace, [e.id for e in entities]))
    assert len(retired) > 20
    for _ in range(12):
        scored = [(e, float(rng.choice([1, 2, 3, 4]))) for e in rng.sample(entities, rng.randint(0, len(entities)))]
        for k in (0, 1, 2, 5, 17, len(scored), len(scored) + 3):
            assert pairs(run(_live(g, g.namespace, scored, None, k))) == pairs(run(old_live(g, scored, k)))


def leading_window(ranked, retired, k):
    end, size = 0, k + 16
    while end < len(ranked) and sum(e.id not in retired for e, _ in ranked[:end]) < k:
        end, size = end + size, size * 2
    return [e.id for e, _ in ranked[:end]]


@pytest.mark.parametrize("seed", range(2))
def test_scan_seeds_matches_ranking_every_live_entity_and_judges_only_the_leading_window(seed, monkeypatch):
    g, rng, _ = retired_graph(seed)
    entries = run(_seed_index(g, g.namespace))
    real = _ops.retired_entities
    judged = []

    async def spy(runner, ns, ids):
        judged.extend(ids)
        return await real(runner, ns, ids)

    for query in ("alpha", "beta gamma", "delta alpha notes"):
        tokens = _tokens(query)
        scored = _index_scores(entries, tokens, set(), None)
        retired = run(real(g.store, g.namespace, [e.id for e, _ in scored]))
        for k in (1, 3, 20):
            want = run(old_live(g, scored, k))
            judged.clear()
            monkeypatch.setattr(_ops, "retired_entities", spy)
            assert pairs(run(_scan_seeds(g, g.namespace, tokens, k, set(), None, None))) == pairs(want)
            monkeypatch.setattr(_ops, "retired_entities", real)
            assert judged == leading_window(sorted(scored, key=_seed_rank), retired, k)


def test_live_judges_only_the_leading_window_when_it_has_k_survivors(monkeypatch):
    g = fresh_graph("livewin")
    names = [f"alpha n{i}" for i in range(200)]
    entities = run(g.insert.facts({"entities": [{"type": "Topic", "name": n} for n in names]})).entities
    judged = []
    real = _ops.retired_entities

    async def spy(runner, ns, ids):
        judged.append(len(ids))
        return await real(runner, ns, ids)

    monkeypatch.setattr(_ops, "retired_entities", spy)
    scored = [(e, float(i)) for i, e in enumerate(entities)]
    assert pairs(run(_live(g, g.namespace, scored, None, 2))) == pairs(heapq.nsmallest(2, scored, key=_seed_rank))
    assert judged == [18]
