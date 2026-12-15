import gc
import random
import weakref

from helpers import fresh_graph, run

from selfgraph import _seedscan, retrieval

WORDS = [
    "card",
    "cards",
    "charge",
    "charging",
    "ann",
    "acme",
    "billing",
    "x",
    "q",
    "río",
    "東京",
    "payments",
    "pay",
    "cardholder",
    "re",
    "ab",
]
TYPES = ["Person", "Company", "Function"]


def _name(rng):
    return " ".join(rng.choice(WORDS) for _ in range(rng.randint(1, 3)))


def _no_tables(entries):
    return None


def test_seed_tables_score_exactly_like_the_entry_loop(monkeypatch):
    rng = random.Random(11)
    g = fresh_graph("seedtables", resolver="exact")

    async def check():
        entities = []
        for i in range(120):
            e = {"type": rng.choice(TYPES), "name": f"{_name(rng)} {i}" if rng.random() < 0.8 else rng.choice(WORDS)}
            if rng.random() < 0.3:
                e["aliases"] = [_name(rng)]
            if rng.random() < 0.3:
                e["properties"] = {"note": _name(rng)}
            entities.append(e)
        await g.insert.facts({"entities": entities})
        entries = await retrieval._seed_index(g, g.namespace)
        assert entries
        key = retrieval.partial(
            retrieval._ops.entity_type_key,
            canonical=retrieval.partial(retrieval.canonical_entity_type, schema=g.schema),
        )
        for _ in range(200):
            tokens = set(retrieval._tokens(_name(rng) + " " + rng.choice(WORDS)))
            exact = {t for t in tokens if len(t) < 3} if rng.random() < 0.5 else set()
            choice = rng.random()
            if choice < 0.4:
                keep = None
            elif choice < 0.8:
                keep = _seedscan.TypeKeep(key, {key(rng.choice(TYPES))})
            else:
                keep = lambda e: len(e.name) % 2 == 0  # noqa: E731  a filter that is not by type
            fast = retrieval._index_scores(entries, tokens, exact, keep)
            with monkeypatch.context() as m:
                m.setattr(_seedscan, "tables", _no_tables)
                slow = retrieval._index_scores(entries, tokens, exact, keep)
            assert [(e.id, s) for e, s in fast] == [(e.id, s) for e, s in slow]
        page = (await g.search("card", types=["Person"], kinds=["entity"], k=5)).model_dump()
        with monkeypatch.context() as m:
            m.setattr(_seedscan, "tables", _no_tables)
            assert (await g.search("card", types=["Person"], kinds=["entity"], k=5)).model_dump() == page

    run(check())


def test_seed_tables_refuse_documents_holding_nul():
    entries = [(None, "a\x00b", 2, {}, "a")]
    assert _seedscan.tables(entries) is None


class _Typed:
    type = "Person"


def _entries(word, n):
    out = _seedscan.SeedEntries()
    out.extend((_Typed(), f"{word} {i}", 2, {word: 1, str(i): 1}, f"{word} {i}") for i in range(n))
    return out


def test_seed_tables_stay_with_each_index_when_searches_alternate():
    a, b = _entries("card", 50), _entries("acme", 50)
    ta, tb = _seedscan.tables(a), _seedscan.tables(b)
    assert ta is not None and tb is not None and ta is not tb
    for _ in range(3):
        assert _seedscan.tables(a) is ta
        assert _seedscan.tables(b) is tb


def test_seed_tables_are_dropped_with_their_index():
    entries = _entries("card", 50)
    held = weakref.ref(_seedscan.tables(entries))
    del entries
    gc.collect()
    assert held() is None
