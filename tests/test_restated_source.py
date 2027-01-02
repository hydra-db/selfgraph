from helpers import fresh_graph, run, utc

from selfgraph import Extraction


def _facts(*rows):
    """Build facts with one Thing per name and one relation per row.

    @param rows (tuple[str, str, str]): each relation as (from name, type, to name).
    @return (Extraction): the facts.
    """
    names = sorted({name for a, _, b in rows for name in (a, b)})
    return Extraction.model_validate(
        {
            "entities": [{"type": "Thing", "name": name} for name in names],
            "relations": [{"from_entity": f"thing:{a}", "type": t, "to_entity": f"thing:{b}"} for a, t, b in rows],
        }
    )


def test_1605_a_fact_a_source_states_again_comes_back_over_another_sources_rival():
    schema = {"relations": [{"type": "WORKS_AT", "from": {"max_count": 1}}]}
    g = fresh_graph("restated-return", schema=schema, contradiction="supersede")
    entities = [{"type": "Person", "name": "Ann"}, *({"type": "Company", "name": n} for n in ("Globex", "Initech"))]

    def facts(company, stance, weight):
        return {
            "entities": entities,
            "relations": [
                {
                    "from_entity": "person:ann",
                    "type": "WORKS_AT",
                    "to_entity": f"company:{company}",
                    "properties": {} if weight is None else {"weight": weight},
                }
            ],
            "preferences": [
                {
                    "subject_entity": "person:ann",
                    "stance": stance,
                    "key": "vendor",
                    "value_entity": "company:globex",
                    "strength": weight,
                }
            ],
        }

    seen = []
    for source, text, stated in (
        ("hr", "list", facts("globex", "disinterest", 0.5)),
        ("note", "v1", facts("initech", "preference", None)),
        ("note", "v2", facts("globex", "disinterest", 0.9)),
        ("note", "v3", facts("initech", "preference", None)),
        ("log", "entry", facts("globex", "disinterest", None)),
    ):
        run(g.insert.text(text, source_id=source, facts=stated, replace_source=True))
        [relation] = run(g.relations.list()).items
        [preference] = run(g.preferences.list()).items
        seen.append((relation.to_entity, preference.stance))
    globex, initech = ("company:globex", "disinterest"), ("company:initech", "preference")
    assert seen == [globex, initech, globex, initech, ("company:initech", "disinterest")]


def test_1605_a_returned_fact_starts_again_when_its_stored_start_is_too_early():
    schema = {"relations": [{"type": "CALLS", "from": {"max_count": 1}}]}
    cases = {
        "other:bob note:cy note: note:bob note:cy third:cy note:bob": ["thing:bob"],
        "note:bob@2020 note:cy third:cy note:bob": ["thing:bob"],
        "note:bob@2020 note:cy note:bob": ["thing:bob"],
        "note:bob note:cy late:bob": ["thing:cy"],
    }
    seen = {}
    for steps in cases:
        g = fresh_graph("restated-start", schema=schema, contradiction="supersede")
        for i, step in enumerate(steps.split()):
            source, _, rest = step.partition(":")
            name, _, year = rest.partition("@")
            facts = _facts(*([("ann", "CALLS", name)] if name else []))
            when = utc(int(year)) if year else None
            run(g.insert.text(f"text {i}", source_id=source, facts=facts, event_time=when, replace_source=True))
        seen[steps] = [r.to_entity for r in run(g.relations.list()).items]
    assert seen == cases


def test_a_replacement_of_a_source_that_was_retired_and_came_back_returns_its_source_count():
    g = fresh_graph("restated-came-back")
    text = "Ann works at Acme."
    works = {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}
    facts = {"entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}], "relations": [works]}
    run(g.insert.text(text, source_id="crm", facts=facts))
    run(g.sources.retire("crm"))
    run(g.insert.text(text, source_id="crm", facts=facts))
    led = {**facts, "relations": [{**works, "properties": {"role": "lead"}}]}
    result = run(g.insert.text(text, source_id="crm", facts=led, replace_source=True))
    assert [r.source_count for r in result.relations] == [1]
    assert [r.source_count for r in run(g.relations.list()).items] == [1]
