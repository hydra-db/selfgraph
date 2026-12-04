from helpers import fresh_graph, run

from selfgraph import SelfGraph
from selfgraph.errors import unsupported_read
from selfgraph.retrieval import mark_partial

FACTS = {
    "entities": [
        {"type": "Person", "name": "Ann"},
        {"type": "Company", "name": "Acme"},
        {"type": "Company", "name": "Acme Labs"},
    ],
    "relations": [{"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}],
}


class _Hooked:
    def __init__(self, store, candidates=None, partial=False):
        self._store, self._candidates, self._partial, self.asked = store, candidates, partial, []

    def __getattr__(self, name):
        return getattr(self._store, name)

    async def seed_candidates(self, ns, terms):
        self.asked.append(sorted(terms))
        return [await self._store.get_node(ns, "Entity", eid) for eid in self._candidates]

    async def match_edges(self, ns, **kwargs):
        if self._partial:
            mark_partial()
        return await self._store.match_edges(ns, **kwargs)


def _graph(**hooks):
    base = fresh_graph("hooks")
    run(base.insert.facts(FACTS))
    store = _Hooked(base.store, **hooks)
    return SelfGraph(store, namespace=base.namespace), store


def test_a_store_with_seed_candidates_seeds_only_from_them():
    g, store = _graph(candidates=["company:acme-labs"])
    result = run(g.retrieve("who works at Acme"))
    assert [s.id for s in result.seeds] == ["company:acme-labs"]
    assert store.asked == [["acme", "works"]]
    assert run(g.retrieve("nobody here")).reason == "no_seeds_matched"


def test_a_read_a_store_cut_short_marks_each_walk_result_truncated():
    g, _ = _graph(partial=True)
    retrieved = run(g.retrieve(entity_ids=["person:ann"]))
    assert retrieved.truncated and retrieved.model_dump()["truncated"] is True
    assert run(g.neighbors("person:ann")).truncated
    path = run(g.find_path("person:ann", "company:acme"))
    assert path.found and path.truncated


def test_a_complete_read_leaves_truncated_out_of_the_retrieve_and_path_output():
    g, _ = _graph(candidates=["person:ann"])
    assert "truncated" not in run(g.retrieve("Ann")).model_dump()
    assert "truncated" not in run(g.find_path("person:ann", "company:acme")).model_dump()
    assert run(g.neighbors("person:ann")).truncated is False


class _CutHub(_Hooked):
    async def match_edges(self, ns, **kwargs):
        rows = await self._store.match_edges(ns, **kwargs)
        if "company:acme" in (kwargs.get("to_in") or ()):
            mark_partial()
            return [r for r in rows if r["from_id"] != "person:bob"]
        return rows


def test_find_path_holds_when_a_cut_read_lets_the_searches_meet_early():
    base = fresh_graph("hooks")
    people = ["ann", "bob", "carl", "dave"]
    run(
        base.insert.facts(
            {
                "entities": [{"type": "Company", "name": "Acme"}, *({"type": "Person", "name": p} for p in people)],
                "relations": [
                    {"from_entity": f"person:{p}", "type": "WORKS_AT", "to_entity": "company:acme"} for p in people
                ],
            }
        )
    )
    g = SelfGraph(_CutHub(base.store), namespace=base.namespace)
    path = run(g.find_path("person:ann", "person:bob"))
    assert path.found and path.truncated
    assert [(s.direction, s.entity.id) for s in path.steps] == [("out", "company:acme"), ("in", "person:bob")]


class _NoScans(_Hooked):
    async def match_nodes(self, ns, label, **kwargs):
        if "any_of" not in kwargs:
            raise unsupported_read("list every entity")
        return await self._store.match_nodes(ns, label, **kwargs)


def test_readiness_reports_a_store_that_refuses_full_scans_as_reachable():
    base = fresh_graph("hooks")
    ready = run(SelfGraph(_NoScans(base.store), namespace=base.namespace).readiness())
    assert (ready.ready, ready.reachable, ready.counts) == (True, True, {})
    assert ready.error.startswith("the postgres store cannot list every entity")
