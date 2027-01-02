import random
import time

import pytest
from helpers import fresh_graph, run

from selfgraph import resolution

JANE, JD = "person:jane-doe", "person:jd"


def _people(*rows):
    """Build person inputs whose ids are their lowercase names.

    @param rows (tuple[str, list[str], dict]): each name, aliases, and external ids.
    @return (list[dict]): the entity inputs.
    """
    return [
        {"id": f"person:{name.lower()}", "type": "Person", "name": name, "aliases": aliases, "external_ids": external}
        for name, aliases, external in rows
    ]


def _groups(g, **kwargs):
    return [(d.entities, d.reason) for d in run(g.maintenance.duplicate_entities(**kwargs))]


def _unmerge(g, survivor):
    """Undo the one live merge a survivor has.

    @param g (SelfGraph): the graph.
    @param survivor (str): the surviving entity id.
    @return (None): nothing.
    """
    [live] = [m for m in run(g.entities.merges(survivor)).items if m.reverted_at is None]
    run(g.entities.unmerge(live.id))


def _split(g, a, b):
    """Merge two stored entities by hand and undo it.

    @param g (SelfGraph): the graph.
    @param a (str): the surviving entity id.
    @param b (str): the absorbed entity id.
    @return (None): nothing.
    """
    run(g.entities.unmerge(run(g.entities.merge(a, b)).merges[0].id))


def _split_by_alias():
    """Store two people whom the resolver merges by alias, and split them.

    @return (SelfGraph): the graph.
    """
    g = fresh_graph("split")
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Jane Doe", "aliases": ["JD"]}]}, source_id="a"))
    run(g.insert.facts({"entities": [{"type": "Person", "name": "JD"}]}, source_id="b"))
    _unmerge(g, JANE)
    return g


def _clean_up(g):
    """Run the cleanup loop docs/maintenance.md shows.

    @param g (SelfGraph): the graph.
    @return (None): nothing.
    """
    for group in run(g.maintenance.duplicate_entities(threshold=1.0)):
        survivor, *rest = group.entities
        for absorbed in rest:
            run(g.entities.merge(survivor, absorbed))


def _ids(g):
    return [e.id for e in run(g.entities.list(limit=1000)).items]


def test_2376_cleanup_loop_keeps_a_split_pair_apart():
    g = _split_by_alias()
    assert _groups(g) == []
    _clean_up(g)
    assert _ids(g) == [JANE, JD]


def test_2376_a_split_pair_does_not_count_toward_limit():
    g = fresh_graph("split", resolver="exact")
    run(
        g.insert.facts(
            {"entities": _people(("A", ["Nick"], {}), ("B", ["Nick"], {}), ("C", ["Dusty"], {}), ("D", ["Dusty"], {}))}
        )
    )
    _split(g, "person:a", "person:b")
    assert _groups(g, limit=1) == [(["person:c", "person:d"], "alias")]


@pytest.mark.parametrize("partner,left", [("person:a", "person:b"), ("person:b", "person:a")])
def test_2376_a_third_match_joins_the_side_it_matches_best(partner, left):
    g = fresh_graph("split", resolver="exact")
    ids = {"person:c": {"crm": "1"}, partner: {"crm": "1"}}
    run(g.insert.facts({"entities": _people(*((n, ["Nick"], ids.get(f"person:{n.lower()}", {})) for n in "ABC"))}))
    _split(g, "person:a", "person:b")
    assert _groups(g) == [([partner, "person:c"], "external_id")]
    _clean_up(g)
    assert _ids(g) == sorted([partner, left])
    assert _groups(g) == []


def test_2376_an_equal_third_match_joins_the_first_side_by_id():
    g = fresh_graph("split", resolver="exact")
    run(g.insert.facts({"entities": _people(*((n, ["Nick"], {}) for n in "ABC"))}))
    _split(g, "person:b", "person:a")
    assert _groups(g) == [(["person:a", "person:c"], "alias")]


@pytest.mark.parametrize(
    "absorbed,held,undone",
    [
        ("person:a", ["person:b", "person:d"], [["person:a", "person:d"], ["person:b", "person:c"]]),
        ("person:b", ["person:a", "person:d"], [["person:a", "person:c"], ["person:b", "person:d"]]),
    ],
)
def test_2376_a_split_follows_a_side_merged_into_others(absorbed, held, undone):
    g = fresh_graph("split", resolver="exact")
    run(g.insert.facts({"entities": _people(*((n, ["Nick"], {}) for n in "ABCD"))}))
    _split(g, "person:a", "person:b")
    first = run(g.entities.merge("person:c", absorbed)).merges[0]
    assert _groups(g) == [(held, "alias")]
    second = run(g.entities.merge("person:d", "person:c")).merges[0]
    assert _groups(g) == []
    run(g.entities.unmerge(second.id))
    run(g.entities.unmerge(first.id))
    assert _groups(g) == [(group, "alias") for group in undone]


def test_2376_a_pair_split_again_stays_apart():
    g = _split_by_alias()
    _split(g, JANE, JD)
    assert _groups(g) == []
    _split(g, JD, JANE)
    assert _groups(g) == []


def test_2376_a_split_after_an_older_live_merge_of_the_pair_still_holds():
    g = _split_by_alias()
    run(g.entities.merge(JD, JANE))
    run(g.entities.create("Jane Doe", "Person", id=JANE, aliases=["JD"]))
    assert _groups(g) == [([JANE, JD], "alias")]
    _split(g, JANE, JD)
    assert _groups(g) == []


def test_2376_a_split_stays_with_an_entity_created_again_after_a_merge_absorbed_it():
    g = fresh_graph("split", resolver="exact")
    run(g.insert.facts({"entities": _people(*((n, ["Nick"], {}) for n in "ABC"))}))
    run(g.entities.merge("person:c", "person:a"))
    run(g.entities.create("A", "Person", id="person:a", aliases=["Nick"]))
    _split(g, "person:a", "person:b")
    assert _groups(g) == [(["person:a", "person:c"], "alias")]


@pytest.mark.parametrize("eid", [JANE, JD])
def test_2376_a_split_ends_when_one_side_is_deleted(eid):
    g = _split_by_alias()
    assert _groups(g) == []
    run(g.entities.delete(eid))
    name, aliases = ("Jane Doe", ["JD"]) if eid == JANE else ("JD", [])
    run(g.entities.create(name, "Person", id=eid, aliases=aliases))
    assert _groups(g) == [([JANE, JD], "alias")]


def test_2376_a_split_survives_rename_type_and_its_record_names_the_new_ids():
    g = _split_by_alias()
    run(g.maintenance.rename_type("Person", "Human", dry_run=False))
    assert _groups(g) == []
    [record] = run(g.entities.merges("human:jane-doe")).items
    assert (record.survivor_id, record.absorbed_id) == ("human:jane-doe", "human:jd")
    run(g.entities.delete("human:jd"))
    run(g.entities.create("JD", "Human"))
    assert _groups(g) == [(["human:jane-doe", "human:jd"], "alias")]


@pytest.mark.parametrize("moves", ["rename", (JANE, JD), (JD, JANE)])
@pytest.mark.parametrize("survivor,absorbed", [(JANE, JD), (JD, JANE)])
def test_2376_a_split_that_a_merge_ended_stays_ended_through_new_types(survivor, absorbed, moves):
    g = _split_by_alias()
    live = run(g.entities.merge(survivor, absorbed)).merges[0]
    name, aliases = ("Jane Doe", ["JD"]) if absorbed == JANE else ("JD", [])
    run(g.entities.create(name, "Person", id=absorbed, aliases=aliases))
    assert _groups(g) == [([JANE, JD], "alias")]
    for old, new in (("person", "human"), ("human", "member")):
        if moves == "rename":
            run(g.maintenance.rename_type(old, new, dry_run=False))
        else:
            for eid in moves:
                run(g.entities.retype(eid.replace("person", old), new))
        assert _groups(g) == [([f"{new}:jane-doe", f"{new}:jd"], "alias")]
    run(g.entities.unmerge(live.id))
    assert absorbed in _ids(g)
    assert _groups(g) == []


@pytest.mark.parametrize("order", [("b", "c"), ("c", "b")])
def test_2376_a_split_that_its_holder_ended_stays_ended_through_retype(order):
    g = fresh_graph("split", resolver="exact")
    run(g.insert.facts({"entities": _people(*((n, ["Nick"], {}) for n in "ABC"))}))
    _split(g, "person:a", "person:b")
    run(g.entities.merge("person:c", "person:a"))
    assert _groups(g) == []
    run(g.entities.merge("person:b", "person:c"))
    run(g.entities.create("C", "Person", id="person:c", aliases=["Nick"]))
    assert _groups(g) == [(["person:b", "person:c"], "alias")]
    for name in order:
        run(g.entities.retype(f"person:{name}", "Human"))
    assert _groups(g) == [(["human:b", "human:c"], "alias")]


def test_2376_a_long_chain_of_merges_is_followed_once():
    size, at = 20_000, "2026-01-01T00:00:00+00:00"
    chain = [{"id": f"m{n}", "survivor_id": f"e{n + 1}", "absorbed_id": f"e{n}", "created_at": at} for n in range(size)]
    undone = [{**row, "id": f"u{n}", "survivor_id": "peer", "reverted_at": at} for n, row in enumerate(chain)]

    class Runner:
        async def iter_nodes(self, ns, label, page):
            yield [*chain, *undone]

    began = time.perf_counter()
    apart = run(resolution._split_pairs(Runner(), "ns", {"peer", f"e{size}"}))
    assert time.perf_counter() - began < 5
    assert apart == {"peer": {f"e{size}"}, f"e{size}": {"peer"}}


@pytest.mark.parametrize("order", [(JANE, JD), (JD, JANE)])
def test_2376_a_split_survives_retyping_each_side(order):
    g = _split_by_alias()
    for eid in order:
        run(g.entities.retype(eid, "Human"))
    assert _groups(g) == []


def test_2376_a_split_survives_erasing_a_source_and_a_snapshot():
    g = _split_by_alias()
    run(g.insert.facts({"entities": [{"type": "Person", "name": "JD"}]}, source_id="c"))
    run(g.sources.erase("b"))
    assert _ids(g) == [JANE, JD]
    assert _groups(g) == []
    copy = fresh_graph("split_copy")
    run(copy.import_snapshot(run(g.export_snapshot(allow_inconsistent=True))))
    assert _groups(copy) == []


def test_2376_random_splits_never_share_a_group_and_leave_the_rest_as_it_was():
    rng = random.Random(2376)
    for i in range(12):
        g = fresh_graph(f"split_random{i}", resolver="exact")
        names = [f"N{n:02}" for n in range(14)]
        rows = [(n, rng.sample(["Nick", "Dusty", "Ginger", "Shorty", "Red"], rng.randint(0, 2)), {}) for n in names]
        run(g.insert.facts({"entities": _people(*rows)}))
        before = _groups(g)
        ids = [f"person:{n.lower()}" for n in names]
        pairs = [tuple(rng.sample(ids, 2)) for _ in range(rng.randint(1, 5))]
        for a, b in pairs:
            _split(g, a, b)
        after = _groups(g)
        seen = [eid for group, _ in after for eid in group]
        assert len(seen) == len(set(seen))
        assert not any({a, b} <= set(group) for group, _ in after for a, b in pairs)
        whole = [d for d in before if not any({a, b} <= set(d[0]) for a, b in pairs)]
        assert [d for d in after if d in whole] == whole
        assert all(any(set(group) <= set(old) for old, _ in before) for group, _ in after)
