import pytest
from helpers import employment_graph, fresh_graph, instant, run

SCHEMA = {
    "relations": [
        {
            "type": "WORKS_AT",
            "aliases": ["EMPLOYED_AT"],
            "synonyms": ["on the payroll of"],
            "from": {"types": ["Person"]},
            "to": {"types": ["Company"]},
        }
    ]
}
FACT = "Ann -[WORKS_AT]-> Acme"


def linked(prefix, rtype="WORKS_AT", others=(), **kwargs):
    g = fresh_graph(prefix, **kwargs)
    for name, kind in (("Ann", "Person"), ("Acme", "Company"), *others):
        run(g.entities.create(name, kind))
    run(g.relations.create("person:ann", rtype, "company:acme"))
    return g


def seeds(g, query, **options):
    return [s.id for s in run(g.retrieve(query, **options)).seeds]


@pytest.mark.parametrize("strategy", ["bfs", "dfs", "ppr"])
def test_a_relation_type_alone_retrieves_a_relation_with_no_source(strategy):
    g = linked("by-type")
    for query in ("WORKS_AT", "works at", "What WORKS_AT relationships are recorded?"):
        result = run(g.retrieve(query, strategy=strategy))
        assert [(s.id, s.score) for s in result.seeds] == [("person:ann", 1.0), ("company:acme", 1.0)], query
        assert result.reason is None and FACT in result.context, query
    assert run(g.check_answerable("WORKS_AT")).verdict == "answerable"
    assert run(g.retrieve("OWNS")).reason == "no_seeds_matched"


def test_a_weak_entity_match_does_not_hide_the_relation_type():
    g = linked("by-type-weak", others=[("Water Works Museum", "Place")])
    result = run(g.retrieve("WORKS_AT"))
    assert [s.id for s in result.seeds] == ["place:water-works-museum", "person:ann", "company:acme"]
    assert FACT in result.context and "Water Works Museum" in result.context
    assert seeds(g, "WORKS_AT", k=1) == ["place:water-works-museum"]


def test_relation_type_seeds_do_not_reorder_what_other_seeds_reach():
    others = [("Water Works Museum", "Place"), ("Bob", "Person"), ("Cy", "Person"), ("Dee", "Person")]
    g = linked("by-type-order", others=others)
    museum = "place:water-works-museum"
    for ends in (
        (museum, "GUIDED_BY", "person:bob"),
        (museum, "GUIDED_BY", "person:dee"),
        ("person:dee", "LIKES", "company:acme"),
        ("person:bob", "KNOWS", "person:cy"),
    ):
        run(g.relations.create(*ends))
    result = run(g.retrieve("WORKS_AT"))
    assert [s.id for s in result.seeds] == [museum, "person:ann", "company:acme"]
    context = result.context
    assert context.index("Bob -[KNOWS]-> Cy") < context.index("Dee -[LIKES]-> Acme") < context.index(FACT)


def test_a_query_that_names_an_entity_or_asks_about_one_gains_no_relation_type_seeds():
    g = linked("by-type-named", others=[("Bob", "Person")])
    run(g.relations.create("person:bob", "WORKS_AT", "company:acme"))
    assert set(seeds(g, "who works where")) == {"person:ann", "person:bob", "company:acme"}
    assert seeds(g, "where does Ann work") == ["person:ann"]
    run(g.entities.create("Payment API", "Service"))
    assert seeds(g, "who works on payments") == ["service:payment-api"]


def test_part_of_a_relation_type_matches_only_when_nothing_else_seeds():
    g = linked("by-type-part", "HAS_BILLING_OWNER")
    assert seeds(g, "owner") == ["person:ann", "company:acme"]
    assert run(g.check_answerable("owner")).verdict == "answerable"
    assert seeds(g, "owner invoices") == []
    run(g.entities.create("Owner Manual", "Book"))
    assert seeds(g, "owner") == ["book:owner-manual"]


def test_an_alias_matches_at_every_tier_and_a_synonym_from_the_synonyms_tier():
    g = linked("by-type-schema", schema=SCHEMA)
    both = ["person:ann", "company:acme"]
    assert [seeds(g, "employed at", seeds=tier) for tier in ("bm25", "synonyms")] == [both, both]
    assert [seeds(g, "on the payroll of", seeds=tier) for tier in ("bm25", "synonyms")] == [[], both]


def test_relation_type_seeds_are_capped_and_shared_between_types():
    g = fresh_graph("by-type-cap")
    entities = [{"type": "Company", "name": n} for n in ("Acme", "Globex")]
    entities += [{"type": "Person", "name": f"P{i}"} for i in range(30)]
    relations = [
        {"from_entity": f"person:p{i}", "type": rtype, "to_entity": to}
        for i in range(30)
        for rtype, to in (("LEADS", "company:acme"), ("OWNS", "company:globex"))
    ]
    run(g.insert.facts({"entities": entities, "relations": relations}))
    found = seeds(g, "who owns or leads")
    assert len(found) == 10 and {"company:acme", "company:globex"} <= set(found)
    assert len(seeds(g, "who owns or leads", k=3)) == 3


def test_relation_type_seeds_follow_as_of():
    g = employment_graph("by-type-as-of", contradiction="supersede")
    before = instant()
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    between = instant()
    run(g.relations.create("person:ann", "WORKS_AT", "company:globex"))
    assert seeds(g, "WORKS_AT", as_of=before) == []
    assert seeds(g, "WORKS_AT", as_of=between) == ["person:ann", "company:acme"]
    assert seeds(g, "WORKS_AT") == ["person:ann", "company:globex"]
