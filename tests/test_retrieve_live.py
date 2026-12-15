import heapq

from helpers import fresh_graph, run

from selfgraph import _ops
from selfgraph.retrieval import _live, _seed_rank


def pairs(found):
    return [(e.id, s) for e, s in found]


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
