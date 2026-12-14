from helpers import ANN_ACME_GLOBEX, WORKS_AT_SPEC, fresh_graph, new_graph, run

from selfgraph import EntityInput, Extraction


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


def test_resource_writes_report_their_outcome():
    g = fresh_graph("outcomes-resources")
    ann = run(g.entities.create("Ann", "Person"))
    run(g.entities.create("Acme", "Company"))
    rel = run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    assert (ann.outcome, rel.outcome) == ("created", "created")
    assert run(g.entities.update(ann.id, properties={"age": 3})).outcome == "updated"
    assert run(g.entities.update(ann.id, properties={"age": 3})).outcome == "unchanged"
    assert run(g.relations.update(rel.id, set_properties={"role": "dev"})).outcome == "updated"
    assert run(g.entities.get(ann.id)).outcome is None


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


def test_writes_that_change_a_record_without_moving_its_timestamps_report_updated():
    g = fresh_graph("outcomes-in-place", schema=WORKS_AT_SPEC)
    run(g.insert.facts({"entities": ANN_ACME_GLOBEX}))
    acme = {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}
    run(g.insert.facts({"relations": [acme]}))
    moved = run(
        g.insert.facts({"relations": [acme, {**acme, "to_entity": "company:globex"}]}, contradiction="supersede")
    )
    assert [(r.to_entity, r.is_current, r.outcome) for r in moved.relations] == [
        ("company:acme", False, "updated"),
        ("company:globex", True, "created"),
    ]
    gid = moved.relations[1].id
    assert run(g.relations.certify(gid, by="me")).outcome == "updated"
    assert run(g.relations.certify(gid, by="me")).outcome == "unchanged"
    assert run(g.relations.uncertify(gid)).outcome == "updated"
    run(g.entities.create("Bob", "Person"))
    run(g.entities.create("Robert", "Person"))
    merged = run(g.entities.merge("person:bob", "person:robert"))
    assert (merged.status, merged.outcomes["entities"], [e.outcome for e in merged.entities]) == (
        "updated",
        {"created": 0, "updated": 1, "unchanged": 0},
        ["updated"],
    )
    assert set(merged.outcomes) == {"entities", "relations", "preferences", "decisions"}
    back = run(g.entities.unmerge(merged.merges[0].id))
    assert (back.entity.outcome, back.survivor.outcome) == ("created", "updated")
    assert run(g.entities.retype("person:bob", "Robot")).entity.outcome == "updated"

    class Ann:
        async def extract(self, document):
            return Extraction(entities=[EntityInput(type="Person", name="Ann")])

    texts = fresh_graph("outcomes-skip", extractor=Ann())
    run(texts.insert.text("Ann.", source_id="doc1"))
    skipped = run(texts.insert.text("Ann.", source_id="doc1"))
    assert [w.code for w in skipped.warnings] == ["source_unchanged"]
    assert skipped.outcomes == {kind: dict.fromkeys(("created", "updated", "unchanged"), 0) for kind in merged.outcomes}
