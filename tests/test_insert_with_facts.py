import json

import pytest
from helpers import extracting_llm, fresh_graph, json_file, kuzu_main, mcp_session, run

from selfgraph import Extraction, ValidationError
from selfgraph import ids as _ids

TEXT = "Ann Lee leads the Payments team at Acme. In March, Bob Diaz joined Payments."
QUOTE = "Ann Lee leads the Payments team"
FACTS = {
    "entities": [{"type": "Person", "name": "Ann Lee"}, {"type": "Team", "name": "Payments"}],
    "relations": [
        {"from_entity": "person:ann-lee", "type": "LEADS", "to_entity": "team:payments", "evidence": [{"quote": QUOTE}]}
    ],
}


def evidence_of(graph, relation_id):
    return [(ev.source_id, ev.source_version, ev.quote) for ev in run(graph.relations.evidence(relation_id)).items]


def test_text_with_facts_stores_the_source_without_extracting():
    g = fresh_graph("withfacts")
    result = run(g.insert.text(TEXT, source_id="doc1", facts=FACTS))
    assert sorted(entity.type for entity in result.entities) == ["Person", "Team"]
    assert [relation.type for relation in result.relations] == ["LEADS"]
    assert "extraction" not in result.tiers
    assert evidence_of(g, result.relations[0].id) == [("doc1", result.source_version, QUOTE)]
    retrieved = run(g.retrieve("who leads payments", numbered=True))
    assert retrieved.context.splitlines()[0] == f"SOURCE #1 | {TEXT}"
    assert [record.kind for record in retrieved.evidence][0] == "passage"


def test_extract_writes_nothing_and_its_facts_store_as_insert_text_would():
    llm = extracting_llm([("Person", "Ann Lee"), ("Team", "Payments")], [("Ann Lee", "LEADS", "Payments")])
    g = fresh_graph("extract-only", llm=llm)
    facts = run(g.insert.extract(TEXT, source_id="doc1"))
    assert [(e.type, e.name) for e in facts.entities] == [("Person", "Ann Lee"), ("Team", "Payments")]
    assert run(g.entities.list()).items == [] and run(g.sources.list()).items == []
    calls = len(llm.calls)
    stored = run(g.insert.text(TEXT, source_id="doc1", facts=json.loads(facts.model_dump_json())))
    assert len(llm.calls) == calls
    direct = fresh_graph("extract-direct", llm=llm)
    extracted = run(direct.insert.text(TEXT, source_id="doc1"))
    assert [r.id for r in stored.relations] == [r.id for r in extracted.relations]
    assert evidence_of(g, stored.relations[0].id) == evidence_of(direct, extracted.relations[0].id)


def test_extract_chunks_at_the_sizes_insert_text_stores():
    llm = extracting_llm([("Person", "Ann Lee"), ("Team", "Payments")], [("Ann Lee", "LEADS", "Payments")])
    text = " ".join([TEXT] * 12)
    g = fresh_graph("extract-sizes", llm=llm)
    facts = run(g.insert.extract(text, source_id="doc1", chunk_size=32, chunk_overlap=8))
    stored = run(g.insert.text(text, source_id="doc1", facts=facts, chunk_size=32, chunk_overlap=8))
    direct = fresh_graph("extract-sizes-direct", llm=llm)
    extracted = run(direct.insert.text(text, source_id="doc1", chunk_size=32, chunk_overlap=8))

    def cited(graph, result):
        return sorted(
            (ev.source_version, ev.chunk_id) for ev in run(graph.relations.evidence(result.relations[0].id)).items
        )

    assert cited(g, stored) == cited(direct, extracted)
    assert {chunk.rsplit(":chunk:", 1)[0] for _, chunk in cited(g, stored)} == {stored.source_version}


def test_extracted_facts_stored_with_their_text_leave_a_sync_of_it_unchanged():
    llm = extracting_llm([("Person", "Ann Lee"), ("Team", "Payments")], [("Ann Lee", "LEADS", "Payments")])
    text = " ".join([TEXT] * 12)
    g = fresh_graph("extract-sync", llm=llm)
    for sid, extra in (("doc1", {}), ("doc2", {"instructions": {"relations": "Only payments teams."}})):
        facts = run(g.insert.extract(text, source_id=sid, chunk_size=32, **extra))
        stored = run(g.insert.text(text, source_id=sid, facts=json.loads(facts.model_dump_json()), chunk_size=32))
        assert stored.tiers.get("extraction") == ("llm" if sid == "doc1" else None)
    calls = len(llm.calls)
    again = run(g.insert.text(text, source_id="doc1", chunk_size=32))
    assert [w.code for w in again.warnings] == ["source_unchanged"]
    synced = run(g.insert.sync({"doc1": text}, chunk_size=32))
    assert [(s.source_id, s.status) for s in synced.sources] == [("doc1", "unchanged")]
    assert len(llm.calls) == calls
    synced = run(g.insert.sync({"doc2": text}, chunk_size=32))
    assert [(s.source_id, s.status) for s in synced.sources] == [("doc2", "updated")]


def test_facts_evidence_takes_the_call_source_id_unless_it_names_one():
    g = fresh_graph("inherit")
    evidence = ({"quote": QUOTE}, {"source_id": "other", "quote": QUOTE})
    facts = {**FACTS, "relations": ({**FACTS["relations"][0], "evidence": evidence},)}
    result = run(g.insert.facts(facts, source_id="doc2"))
    assert sorted(evidence_of(g, result.relations[0].id)) == [
        ("doc2", result.source_version, QUOTE),
        ("other", "other:manual", QUOTE),
    ]


def test_replace_source_with_facts_retires_what_only_older_versions_stated():
    g = fresh_graph("replace")
    first = run(g.insert.text(TEXT, source_id="doc1", facts=FACTS))
    joined = {
        "entities": [{"type": "Person", "name": "Bob Diaz"}, {"type": "Team", "name": "Payments"}],
        "relations": [{"from_entity": "person:bob-diaz", "type": "JOINED", "to_entity": "team:payments"}],
    }
    second = run(g.insert.text("Bob Diaz joined Payments.", source_id="doc1", replace_source=True, facts=joined))
    assert second.source_diff.retired == [first.relations[0].id]
    assert [relation.type for relation in second.relations] == ["JOINED"]


def test_replace_source_with_the_same_text_retires_what_the_facts_no_longer_state():
    g = fresh_graph("replace-same")
    joined = {"from_entity": "person:bob-diaz", "type": "JOINED", "to_entity": "team:payments"}
    entities = [*FACTS["entities"], {"type": "Person", "name": "Bob Diaz"}]
    both = {"entities": entities, "relations": [*FACTS["relations"], joined]}
    first = run(g.insert.text(TEXT, source_id="doc1", facts=both))
    leads, bob = (next(r.id for r in first.relations if r.type == kind) for kind in ("LEADS", "JOINED"))
    second = run(g.insert.text(TEXT, source_id="doc1", replace_source=True, facts=FACTS))
    assert second.source_version == first.source_version
    assert second.source_diff.model_dump() == {"kept": [leads], "added": [], "retired": [bob]}
    assert [(w.code, w.message) for w in second.warnings] == [
        ("fact_retired_by_source", f"relation {bob} was retired: source doc1 no longer states it")
    ]
    [retired] = run(g.relations.versions(bob))
    assert (retired.is_current, retired.invalidated_by) == (False, second.source_version)


def test_replace_source_back_to_an_older_text_retires_what_the_facts_no_longer_state():
    g = fresh_graph("replace-revert")

    def uses(*tools):
        people = [{"type": "Person", "name": "Ann Lee"}]
        relations = [{"from_entity": "person:ann-lee", "type": "USES", "to_entity": f"tool:{t}"} for t in tools]
        return {"entities": people + [{"type": "Tool", "name": t} for t in tools], "relations": relations}

    first = run(g.insert.text("Ann uses x, y and z.", source_id="a", facts=uses("x", "y", "z")))
    x, y = (next(r.id for r in first.relations if r.to_entity == f"tool:{t}") for t in "xy")
    second = run(g.insert.text("Ann uses x, y and w.", source_id="a", replace_source=True, facts=uses("x", "y", "w")))
    w = next(r.id for r in second.relations if r.to_entity == "tool:w")
    run(g.insert.text("Ann uses w.", source_id="b", facts=uses("w")))
    third = run(g.insert.text("Ann uses x, y and z.", source_id="a", replace_source=True, facts=uses("x")))
    assert third.source_version == first.source_version
    assert third.source_diff.retired == [y]
    assert [(wr.code, wr.message) for wr in third.warnings] == [
        ("fact_retired_by_source", f"relation {y} was retired: source a no longer states it")
    ]
    assert run(g.relations.get(y)) is None
    assert {rid: run(g.relations.get(rid)).source_count for rid in (x, w)} == {x: 1, w: 1}


def works_at(*names):
    people = [{"type": "Person", "name": n} for n in names]
    relations = [{"from_entity": f"person:{n.lower()}", "type": "WORKS_AT", "to_entity": "company:acme"} for n in names]
    return {"entities": [{"type": "Company", "name": "Acme"}, *people], "relations": relations}


def test_a_version_written_over_several_calls_keeps_every_part_with_restate_off():
    g = fresh_graph("replace-parts")
    first = run(g.insert.text("v1", source_id="doc", facts=works_at("Ann", "Bob", "Cy", "Dee", "Eve", "Fay")))
    fay = next(r.id for r in first.relations if r.from_entity == "person:fay")
    run(g.insert.text("v2", source_id="doc", facts=works_at("Ann", "Bob")))
    run(g.insert.text("v2", source_id="doc", facts=works_at("Cy", "Dee")))
    last = run(g.insert.text("v2", source_id="doc", replace_source=True, restate=False, facts=works_at("Eve")))
    assert last.source_diff.retired == [fay]
    current = sorted(r.from_entity for r in run(g.relations.list()).items)
    assert current == ["person:ann", "person:bob", "person:cy", "person:dee", "person:eve"]
    assert {len(run(g.relations.versions(r.id))) for r in first.relations} == {1}


@pytest.mark.parametrize("extra", [{"facts": FACTS}, {"replace_source": True}])
def test_restate_off_needs_replace_source_and_facts(extra):
    g = fresh_graph("restate-guard")
    with pytest.raises(ValidationError) as caught:
        run(g.insert.text(TEXT, source_id="doc1", restate=False, **extra))
    assert (caught.value.code, caught.value.field) == ("invalid_argument", "restate")
    assert str(caught.value) == (
        "restate needs replace_source and facts: it finishes a version written over several insert.text calls"
    )
    assert run(g.entities.list()).items == []


MEMORY = {
    "entities": [
        {"type": "Person", "name": "Ann Lee"},
        {"type": "Tool", "name": "Stripe"},
        {"type": "Tool", "name": "Adyen"},
        {"type": "Practice", "name": "Mocks"},
    ],
    "preferences": [
        {
            "subject_entity": "person:ann-lee",
            "key": "practice",
            "value_entity": "practice:mocks",
            "stance": "disinterest",
        }
    ],
    "decisions": [{"title": "Use Stripe", "outcome_entity": "tool:stripe", "status": "active"}],
}
ADYEN = {
    "entities": [{"type": "Tool", "name": "Adyen"}],
    "decisions": [{"title": "Use Adyen", "outcome_entity": "tool:adyen", "status": "active"}],
}


def test_replace_source_retires_preferences_and_reverses_decisions_only_older_versions_stated():
    g = fresh_graph("replace-memory")
    first = run(g.insert.text("Ann avoids mocks. Use Stripe.", source_id="note", facts=MEMORY))
    [pref], [dec] = first.preferences, first.decisions
    second = run(g.insert.text("Use Adyen.", source_id="note", replace_source=True, facts=ADYEN))
    reason = "only older versions of source note stated it"
    assert sorted((w.code, w.message) for w in second.warnings) == [
        ("fact_retired_by_source", f"decision {dec.id} was marked reversed: {reason}"),
        ("fact_retired_by_source", f"preference {pref.id} was retired: {reason}"),
    ]
    assert sorted((d.title, d.status) for d in run(g.decisions.list()).items) == [
        ("Use Adyen", "active"),
        ("Use Stripe", "reversed"),
    ]
    [retired] = run(g.preferences.versions(pref.id))
    assert (retired.is_current, retired.invalidated_by) == (False, second.source_version)
    assert "Mocks" not in run(g.retrieve("what does Ann think of mocks")).context
    third = run(g.insert.text("Use Adyen.", source_id="note", replace_source=True, facts=ADYEN))
    assert third.warnings == []


def test_replace_source_keeps_preferences_and_decisions_another_source_states():
    g = fresh_graph("replace-memory-kept")
    first = run(g.insert.text("Ann avoids mocks. Use Stripe.", source_id="note", facts=MEMORY))
    run(g.insert.text("Ann avoids mocks. Use Stripe.", source_id="other", facts=MEMORY))
    second = run(g.insert.text("Use Adyen.", source_id="note", replace_source=True, facts=ADYEN))
    assert second.warnings == []
    assert run(g.preferences.get(first.preferences[0].id)).is_current
    assert run(g.decisions.get(first.decisions[0].id)).status == "active"
    third = run(g.insert.text("Use Adyen.", source_id="other", replace_source=True, facts=ADYEN))
    assert [w.code for w in third.warnings] == ["fact_retired_by_source"] * 2
    assert run(g.preferences.get(first.preferences[0].id)) is None
    assert run(g.decisions.get(first.decisions[0].id)).status == "reversed"


def test_replace_source_brings_back_a_preference_the_text_states_again():
    g = fresh_graph("replace-memory-back")
    first = run(g.insert.text("Ann avoids mocks. Use Stripe.", source_id="note", facts=MEMORY))
    second = run(g.insert.text("Use Adyen.", source_id="note", replace_source=True, facts=ADYEN))
    third = run(g.insert.text("Ann avoids mocks. Use Stripe.", source_id="note", replace_source=True, facts=MEMORY))
    assert [p.is_current for p in third.preferences] == [True]
    versions = run(g.preferences.versions(first.preferences[0].id))
    assert sorted((v.is_current, v.invalidated_by) for v in versions) == [
        (False, second.source_version),
        (True, None),
    ]
    assert run(g.preferences.get(first.preferences[0].id)).is_current
    assert run(g.decisions.get(first.decisions[0].id)).status == "active"


@pytest.mark.parametrize("removed", [False, True])
def test_a_decision_its_source_reversed_comes_back_when_the_text_states_it_again_unlike_a_hand_reversal(removed):
    g = fresh_graph(f"replace-decision-back-{removed}")
    stated = {**MEMORY, "decisions": [{"title": "Use Stripe", "outcome_entity": "tool:stripe"}]}
    [dec] = run(g.insert.text("Use Stripe.", source_id="note", facts=stated)).decisions
    if removed:
        run(g.insert.sync({"note": ""}))
    else:
        run(g.insert.text("Use Adyen.", source_id="note", replace_source=True, facts=ADYEN))
    assert run(g.decisions.get(dec.id)).status == "reversed"
    run(g.insert.text("Use Stripe.", source_id="note", replace_source=True, facts=stated))
    assert run(g.decisions.get(dec.id)).status == "completed"
    run(g.decisions.update(dec.id, status="reversed"))
    run(g.insert.text("Use Stripe. Fees are low.", source_id="note", replace_source=True, facts=stated))
    assert run(g.decisions.get(dec.id)).status == "reversed"


def test_a_reversal_the_replacing_text_states_stays_when_a_later_version_gives_no_status():
    g = fresh_graph("replace-decision-text-reversed")
    stated = {**MEMORY, "decisions": [{"title": "Use Stripe", "outcome_entity": "tool:stripe"}]}
    [dec] = run(g.insert.text("Use Stripe.", source_id="note", facts=stated)).decisions
    reversed_ = {**MEMORY, "decisions": [{**stated["decisions"][0], "status": "reversed"}]}
    run(g.insert.text("Stripe was dropped.", source_id="note", replace_source=True, facts=reversed_))
    assert run(g.decisions.get(dec.id)).status == "reversed"
    run(g.insert.text("Use Stripe, dropped.", source_id="note", replace_source=True, facts=stated))
    assert run(g.decisions.get(dec.id)).status == "reversed"


@pytest.mark.parametrize("unmerge", [False, True])
def test_replace_source_retires_preferences_and_decisions_an_entity_merge_moved(unmerge):
    g = fresh_graph(f"replace-memory-merge-{unmerge}")
    facts = {**MEMORY, "relations": [{"from_entity": "person:ann-lee", "type": "USES", "to_entity": "tool:stripe"}]}
    facts["decisions"] = [{**MEMORY["decisions"][0], "actor_entity": "person:ann-lee"}]
    first = run(g.insert.text("Ann avoids mocks. Ann uses Stripe.", source_id="note", facts=facts))
    run(g.entities.create("Annie", "Person"))
    moved = run(g.entities.merge("person:annie", "person:ann-lee"))
    if unmerge:
        run(g.entities.unmerge(moved.merges[0].id))
    held = first if unmerge else moved
    [rel], [pref], [dec] = held.relations, held.preferences, held.decisions
    second = run(g.insert.text("Use Adyen.", source_id="note", replace_source=True, facts=ADYEN))
    reason = "only older versions of source note stated it"
    assert sorted(w.message for w in second.warnings) == [
        f"decision {dec.id} was marked reversed: {reason}",
        f"preference {pref.id} was retired: {reason}",
        f"relation {rel.id} was retired: {reason}",
    ]
    assert run(g.preferences.get(pref.id)) is None
    assert run(g.decisions.get(dec.id)).status == "reversed"


def test_deleting_an_entity_drops_the_source_evidence_of_its_preferences_and_decisions():
    g = fresh_graph("replace-memory-delete")
    adyen = {"subject_entity": "person:ann-lee", "key": "tool", "value_entity": "tool:adyen"}
    facts = {**MEMORY, "preferences": [*MEMORY["preferences"], adyen]}
    first = run(g.insert.text("Ann avoids mocks. Use Stripe.", source_id="note", facts=facts))
    [kept] = [p.id for p in first.preferences if p.value_entity == "tool:adyen"]
    run(g.entities.delete("practice:mocks"))
    run(g.entities.delete("tool:stripe"))
    run(g.entities.create("Mocks", "Practice"))
    run(g.entities.create("Stripe", "Tool"))
    pref = run(g.preferences.create("person:ann-lee", "practice", "practice:mocks", stance="disinterest"))
    dec = run(g.decisions.create("Use Stripe", outcome_entity="tool:stripe", status="active"))
    assert {pref.id, kept} == {p.id for p in first.preferences}
    assert dec.id == first.decisions[0].id
    second = run(g.insert.text("Use Adyen.", source_id="note", replace_source=True, facts=ADYEN))
    reason = "only older versions of source note stated it"
    assert [w.message for w in second.warnings] == [f"preference {kept} was retired: {reason}"]
    assert run(g.preferences.get(pref.id)).is_current
    assert run(g.decisions.get(dec.id)).status == "active"


def test_strict_mode_rejects_caller_facts_outside_the_schema():
    g = fresh_graph("strict", schema={"entities": [{"name": "Person"}]}, schema_mode="strict")
    with pytest.raises(ValidationError) as caught:
        run(g.insert.text(TEXT, source_id="doc1", facts=FACTS))
    assert caught.value.code == "schema_violation"
    assert run(g.entities.list()).items == []


@pytest.mark.parametrize("extra", [{"instructions": {"entities": "people"}}, {"prompts": {}}])
def test_facts_with_extraction_settings_is_rejected(extra):
    g = fresh_graph("guard")
    with pytest.raises(ValidationError) as caught:
        run(g.insert.text(TEXT, source_id="doc1", facts=FACTS, **extra))
    assert (caught.value.code, caught.value.field) == ("invalid_argument", "facts")
    assert str(caught.value) == "instructions and prompts guide extraction, which facts skip; pass one or the other"
    assert run(g.entities.list()).items == []


def test_cli_and_mcp_take_facts_with_the_text(tmp_path, capsys):
    path = json_file(tmp_path, "facts.json", FACTS)
    assert kuzu_main(tmp_path, "insert", "text", TEXT, "--source-id", "doc1", "--facts", path) == 0
    inserted = json.loads(capsys.readouterr().out)
    assert sorted(entity["type"] for entity in inserted["entities"]) == ["Person", "Team"]
    with mcp_session() as server:
        result = run(server.insert_text(TEXT, source_id="doc1", facts=FACTS))
        [relation_id] = result["relations"]
        assert run(server.get_relation(relation_id))["type"] == "LEADS"
        with pytest.raises(ValidationError) as caught:
            run(server.insert_text(TEXT, source_id="doc1", facts=FACTS, restate=False))
        assert (caught.value.field, str(caught.value)) == (
            "restate",
            "restate needs replace_source and facts: it finishes a version written over several insert.text calls",
        )


def test_a_source_that_drops_a_hand_written_preference_or_decision_leaves_it_current():
    g = fresh_graph("replace-memory-hand")
    run(g.entities.create("Ann Lee", "Person"))
    run(g.entities.create("Mocks", "Practice"))
    pref = run(g.preferences.create("person:ann-lee", "practice", "practice:mocks", stance="disinterest"))
    dec = run(g.decisions.create("Use Stripe", status="active"))
    stated = {**MEMORY, "decisions": [{"title": "Use Stripe", "status": "active"}]}
    run(g.insert.text("Ann avoids mocks. Use Stripe.", source_id="note", facts=stated))
    second = run(g.insert.text("Use Adyen.", source_id="note", replace_source=True, facts=ADYEN))
    assert second.warnings == []
    assert run(g.preferences.get(pref.id)).is_current
    assert run(g.decisions.get(dec.id)).status == "active"


def test_a_preference_written_by_hand_after_a_source_retired_it_outlives_the_source():
    stated = {"entities": MEMORY["entities"], "preferences": MEMORY["preferences"]}
    for by_hand in (True, False):
        g = fresh_graph(f"replace-memory-rewritten-{by_hand}")
        [pref] = run(g.insert.text("Ann avoids mocks.", source_id="note", facts=stated)).preferences
        run(g.insert.text("Use Adyen.", source_id="note", replace_source=True, facts=ADYEN))
        if by_hand:
            run(g.preferences.create("person:ann-lee", "practice", "practice:mocks", stance="disinterest"))
        run(g.insert.text("Ann avoids mocks.", source_id="note", replace_source=True, facts=stated))
        last = run(g.insert.text("Use Adyen.", source_id="note", replace_source=True, facts=ADYEN))
        retired = f"preference {pref.id} was retired: source note no longer states it"
        assert (retired in [w.message for w in last.warnings]) is not by_hand
        assert (run(g.preferences.get(pref.id)) is not None) is by_hand


@pytest.mark.parametrize("removed", [True, False])
def test_withdrawing_the_opposite_stance_brings_back_the_preference_another_source_states(removed):
    g = fresh_graph(f"replace-memory-stance-{removed}")
    avoids = MEMORY["preferences"][0]
    likes = {"entities": MEMORY["entities"], "preferences": [{**avoids, "stance": "preference"}]}
    [pref] = run(g.insert.text("Ann likes mocks.", source_id="likes", facts=likes)).preferences
    run(g.insert.text("Ann avoids mocks.", source_id="avoids", facts={**MEMORY, "decisions": []}))
    assert run(g.preferences.get(pref.id)) is None
    if removed:
        run(g.insert.sync({"avoids": ""}))
    else:
        run(g.insert.text("Use Adyen.", source_id="avoids", replace_source=True, facts=ADYEN))
    assert [(p.id, p.stance) for p in run(g.preferences.list("person:ann-lee")).items] == [(pref.id, "preference")]


NUL_QUOTE_MESSAGE = "evidence quote cannot contain NUL or unpaired surrogate characters"


@pytest.mark.parametrize("quote", ["a\x00b", "a\ud800b"])
def test_an_evidence_quote_with_a_nul_or_lone_surrogate_is_refused_before_any_write(quote):
    facts = {**FACTS, "relations": [{**FACTS["relations"][0], "evidence": [{"quote": quote}]}]}
    g = fresh_graph("nulquote")
    for call in (
        lambda: g.insert.text(TEXT, source_id="doc1", facts=facts),
        lambda: g.insert.facts(facts, source_id="doc2"),
    ):
        with pytest.raises(ValidationError) as caught:
            run(call())
        assert str(caught.value) == NUL_QUOTE_MESSAGE
        assert caught.value.code == "invalid_argument"
    assert run(g.entities.list()).items == []
    assert run(g.relations.list()).items == []


def test_a_relation_created_by_hand_refuses_a_nul_quote_but_keeps_a_control_character():
    g = fresh_graph("nulquote-hand")
    run(g.insert.facts({"entities": FACTS["entities"]}))
    bad = [{"source_id": "s", "quote": "a\x00b"}]
    with pytest.raises(ValidationError) as caught:
        run(g.relations.create("person:ann-lee", "LEADS", "team:payments", evidence=bad))
    assert str(caught.value) == NUL_QUOTE_MESSAGE
    ok = [{"source_id": "s", "quote": "a\x07b"}]
    kept = run(g.relations.create("person:ann-lee", "LEADS", "team:payments", evidence=ok))
    assert [ev.quote for ev in run(g.relations.evidence(kept.id)).items] == ["a\x07b"]


INVENTED = "The heap dump proves a cache leak in module X with 99% certainty."


def with_evidence(*evidence):
    return {**FACTS, "relations": [{**FACTS["relations"][0], "evidence": list(evidence)}]}


def located(graph, relation_id):
    rows = run(graph.relations.evidence(relation_id)).items
    return sorted(
        ((ev.source_id, ev.quote, ev.chunk_id, ev.start_offset, ev.end_offset) for ev in rows),
        key=lambda row: (row[0], row[3] if row[3] is not None else -1),
    )


def test_a_quote_the_text_does_not_hold_is_dropped_with_a_warning_and_the_relation_kept():
    g = fresh_graph("quote-missing")
    made_up = {"quote": INVENTED, "start_offset": 5000, "end_offset": 5063}
    facts = with_evidence(made_up, {**made_up, "source_id": "other"})
    message = f"quote {INVENTED!r} is not in the text of source 'doc1'; the relation was stored without it"
    for _ in range(2):
        result = run(g.insert.text(TEXT, source_id="doc1", facts=facts))
        assert [(w.code, w.source_id, w.message) for w in result.warnings] == [("quote_not_in_source", "doc1", message)]
        [relation] = result.relations
        assert located(g, relation.id) == [
            ("doc1", None, None, None, None),
            ("other", INVENTED, None, 5000, 5063),
        ]
    given = run(g.insert.facts(with_evidence({"quote": INVENTED}), source_id="doc2"))
    assert given.warnings == []
    assert ("doc2", INVENTED, None, None, None) in located(g, given.relations[0].id)


@pytest.mark.parametrize(
    ("text", "quote", "start", "found", "at"),
    [
        (TEXT, "ann lee  LEADS\nthe payments TEAM", None, QUOTE, 0),
        (TEXT, QUOTE, 40, QUOTE, 0),
        ("Bob Diaz joined Payments. Later, Bob Diaz joined Payments.", "Bob Diaz joined Payments", 30, None, 33),
        ("Bob Diaz joined Payments. Later, Bob Diaz joined Payments.", "Bob Diaz joined Payments", None, None, 0),
        ("\U0001f680 Ann Lee leads the Payments team.", QUOTE, None, QUOTE, 2),
        ("Ann Lee lives on Hauptstraße in Berlin.", "HAUPTSTRASSE", None, "Hauptstraße", 17),
    ],
)
def test_a_quote_the_text_holds_is_stored_in_its_wording_at_its_offsets(text, quote, start, found, at):
    g = fresh_graph("quote-found")
    result = run(g.insert.text(text, source_id="doc1", facts=with_evidence({"quote": quote, "start_offset": start})))
    assert result.warnings == []
    [(_, stored, chunk, begin, end)] = located(g, result.relations[0].id)
    assert stored == text[begin:end] == (found or quote)
    assert (begin, chunk) == (at, _ids.chunk_id(result.source_version, 0))


@pytest.mark.parametrize(("end", "at"), [(58, 33), (20, 0)])
def test_a_repeated_quote_given_only_an_end_offset_takes_the_occurrence_ending_nearest_it(end, at):
    text = "Bob Diaz joined Payments. Later, Bob Diaz joined Payments."
    g = fresh_graph("quote-end")
    facts = with_evidence({"quote": "bob diaz joined payments", "end_offset": end})
    result = run(g.insert.text(text, source_id="doc1", facts=facts))
    assert result.warnings == []
    [(_, stored, _, begin, stop)] = located(g, result.relations[0].id)
    assert (stored, begin, stop) == ("Bob Diaz joined Payments", at, at + 24)


def test_a_quote_takes_the_chunk_that_holds_it_and_none_when_it_spans_two():
    text = "# Team\nAnn Lee leads Payments.\n\n# Hires\nBob Diaz joined Payments.\n"
    later, across = "Bob Diaz joined Payments", "Ann Lee leads Payments.\n\n# Hires"
    g = fresh_graph("quote-chunks")
    facts = with_evidence({"quote": later}, {"quote": across})
    result = run(g.insert.text(text, source_id="doc1", facts=facts, chunking="markdown"))
    assert located(g, result.relations[0].id) == [
        ("doc1", across, None, 7, 39),
        ("doc1", later, _ids.chunk_id(result.source_version, 1), 40, 64),
    ]


@pytest.mark.parametrize("extracted", [False, True])
def test_a_quote_takes_a_chunk_of_the_version_stored_at_a_custom_chunk_size(extracted):
    class Quoting:
        async def extract(self, document):
            return Extraction.model_validate(with_evidence({"source_id": "doc1", "quote": "Bob Diaz joined Payments"}))

    text = "The team met again. " * 40 + "Bob Diaz joined Payments."
    g = fresh_graph(f"quote-sizes-{extracted}", **({"extractor": Quoting()} if extracted else {}))
    facts = None if extracted else with_evidence({"quote": "Bob Diaz joined Payments"})
    result = run(g.insert.text(text, source_id="doc1", facts=facts, chunk_size=32))
    sv = result.source_version
    rows = run(g.store.child_nodes(g.namespace, "SourceVersion", sv, "HAS_CHUNK", "Chunk", order_by="index"))
    holding = [row["id"] for row in rows if "Bob Diaz joined Payments" in row["text"]]
    assert located(g, result.relations[0].id)[0][2] == holding[0] != _ids.chunk_id(sv, 0)


def test_sync_and_the_mcp_insert_text_tool_report_a_quote_the_text_does_not_hold():
    class Quoting:
        async def extract(self, document):
            return Extraction.model_validate(with_evidence({"source_id": "notes.md", "quote": INVENTED}))

    g = fresh_graph("quote-sync", extractor=Quoting())
    synced = run(g.insert.sync({"notes.md": TEXT}))
    assert [(w.code, w.source_id) for w in synced.warnings] == [("quote_not_in_source", "notes.md")]
    with mcp_session() as server:
        result = run(server.insert_text(TEXT, source_id="doc1", facts=with_evidence({"quote": INVENTED})))
        assert [w["code"] for w in result["warnings"]] == ["quote_not_in_source"]
