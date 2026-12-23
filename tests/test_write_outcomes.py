from helpers import fresh_graph, new_graph, run


def outcomes(result):
    return {kind: [(r.id, r.outcome) for r in getattr(result, kind)] for kind in ("entities", "relations")}


def facts(role, *names):
    ents = [{"type": "Person", "name": n} for n in ("Ann", *names)] + [{"type": "Company", "name": "Acme"}]
    rel = {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme", "properties": {"role": role}}
    return {"entities": ents, "relations": [rel]}


def test_insert_reports_what_each_write_created_updated_or_left_unchanged():
    g = fresh_graph("outcomes")
    first = run(g.insert.facts(facts("dev"), source_id="crm"))
    rid = first.relations[0].id
    assert first.status == "created"
    assert first.outcomes["entities"] == {"created": 2, "updated": 0, "unchanged": 0}
    again = run(g.insert.facts(facts("dev"), source_id="crm"))
    assert again.status == "unchanged"
    assert outcomes(again) == {
        "entities": [("person:ann", "unchanged"), ("company:acme", "unchanged")],
        "relations": [(rid, "unchanged")],
    }
    changed = run(g.insert.facts(facts("lead", "Bob"), source_id="crm"))
    assert changed.status == "updated"
    assert outcomes(changed)["relations"] == [(rid, "updated")]
    assert changed.outcomes["entities"] == {"created": 1, "updated": 0, "unchanged": 2}
    assert run(g.insert.facts(facts("lead"))).status == "unchanged"


def test_insert_counts_as_created_only_what_it_wrote_after_taking_the_write_lock(monkeypatch):
    g = fresh_graph("outcomes-race")
    other = new_graph(store=g.store, namespace=g.namespace)
    in_tx = g._in_tx

    async def late(fn, *args, **kwargs):
        monkeypatch.setattr(g, "_in_tx", in_tx)
        await other.insert.facts(facts("dev"), source_id="crm")
        return await in_tx(fn, *args, **kwargs)

    monkeypatch.setattr(g, "_in_tx", late)
    result = run(g.insert.facts(facts("dev"), source_id="crm"))
    assert (result.status, result.outcomes["entities"], result.outcomes["relations"]["created"]) == (
        "unchanged",
        {"created": 0, "updated": 0, "unchanged": 2},
        0,
    )
