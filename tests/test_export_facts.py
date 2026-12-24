import json

import pytest
from helpers import WORKS_AT_SPEC, cli, fresh_graph, run, utc, works_at

from selfgraph import ExportFacts, Extraction, RelationInput, ValidationError, decision_id, relation_id
from selfgraph._serde import json_iso
from selfgraph.runtime import dumps, to_jsonable

ANN_ACME = relation_id("person:ann", "WORKS_AT", "company:acme")
ANN_GLOBEX = relation_id("person:ann", "WORKS_AT", "company:globex")
BOB_ACME = relation_id("person:bob", "WORKS_AT", "company:acme")
BOB_GLOBEX = relation_id("person:bob", "WORKS_AT", "company:globex")
ANN_CY = relation_id("person:ann", "KNOWS", "person:cy")
QUOTE = {"source_id": "cv", "quote": "Ann joined Acme", "start_offset": 0, "end_offset": 15, "confidence": 0.75}
FIRST = {
    "entities": [
        {"type": "Company", "name": "Globex"},
        {"type": "Person", "name": "Ann", "aliases": ["Annie"], "external_ids": {"hr": "7"}, "properties": {"age": 40}},
        {"type": "Person", "name": "Bob"},
        {"type": "Company", "name": "Acme"},
    ],
    "relations": [
        works_at("acme", 2020, evidence=[QUOTE, QUOTE]),
        works_at("acme", 2019, person="bob"),
        {"from_entity": "person:ann", "type": "KNOWS", "to_entity": "person:cy", "properties": {"since": 2001}},
    ],
}
LATER = {
    "relations": [works_at("globex", 2021), works_at("globex", 2021, person="bob")],
    "preferences": [
        {
            "subject_entity": "person:ann",
            "stance": "disinterest",
            "key": "employer",
            "value_entity": "company:acme",
            "about_entity": "person:bob",
            "strength": 0.25,
            "properties": {"why": "commute"},
            "event_time": "2022-03-01T00:00:00Z",
        }
    ],
    "decisions": [
        {
            "title": "Move to Globex",
            "actor_entity": "person:ann",
            "steps": [ANN_GLOBEX, BOB_ACME],
            "summary": "Ann left Acme",
            "outcome_entity": "company:globex",
            "alternative_entities": ["company:acme"],
            "status": "active",
            "event_time": "2021-02-01T00:00:00Z",
        }
    ],
}


def _graph(prefix):
    return fresh_graph(prefix, schema=WORKS_AT_SPEC, contradiction="supersede")


def _filled():
    g = _graph("export")
    run(g.insert.facts(FIRST, source_id="hr", placeholders=True))
    run(g.relations.certify(ANN_ACME, by="alice"))
    run(g.relations.certify(ANN_ACME, by="bob"))
    run(g.insert.facts(LATER))
    return g


def test_export_lists_current_facts_by_id_and_inserts_back_to_the_same_json():
    g = _filled()
    facts = run(g.export_facts())
    out = to_jsonable(facts)
    alice, bob = run(g.relations.get(ANN_ACME)).certifications
    hr = {"source_id": "hr"}
    expected = {
        ANN_ACME: {
            **works_at("acme"),
            "event_time": "2020-01-01T00:00:00Z",
            "evidence": [QUOTE, hr],
            "certifications": [
                {"by": "alice", "at": json_iso(alice.at), "until": json_iso(alice.until)},
                {"by": "bob", "at": json_iso(bob.at)},
            ],
        },
        ANN_GLOBEX: {**works_at("globex"), "event_time": "2021-01-01T00:00:00Z"},
        BOB_GLOBEX: {**works_at("globex", person="bob"), "event_time": "2021-01-01T00:00:00Z"},
        ANN_CY: {**FIRST["relations"][2], "evidence": [hr]},
    }
    assert [e["id"] for e in out["entities"]] == ["company:acme", "company:globex", "person:ann", "person:bob"]
    assert out["entities"][2] == {"id": "person:ann", **FIRST["entities"][1]}
    assert out["relations"] == [{"id": rid, **expected[rid]} for rid in sorted(expected)]
    [pref] = out["preferences"]
    assert pref == {"id": pref["id"], **LATER["preferences"][0]}
    assert out["decisions"] == [
        {"id": decision_id("person:ann", "Move to Globex"), **LATER["decisions"][0], "steps": [ANN_GLOBEX]}
    ]
    empty = _graph("export_back")
    run(empty.insert.facts(facts, placeholders=True))
    again = to_jsonable(run(empty.export_facts()))
    assert again["exported_at"] > out["exported_at"]
    assert dumps({**again, "exported_at": None}) == dumps({**out, "exported_at": None})


def test_an_old_export_does_not_undo_what_was_written_since():
    g = fresh_graph("export_stale")
    pref = {"subject_entity": "person:ann", "key": "db", "value_entity": "tool:pg"}
    liked = {**pref, "key": "editor", "strength": 0.2}
    decision = {"title": "Pick a database", "actor_entity": "person:ann", "outcome_entity": "tool:pg"}
    uses = {"from_entity": "person:ann", "type": "USES", "to_entity": "tool:pg"}
    knows = {**uses, "type": "KNOWS"}
    names = [("Person", "Ann"), ("Tool", "PG"), ("Tool", "My")]
    entities = [{"type": kind, "name": name, "properties": {"note": "old"}} for kind, name in names]
    relations = [{**uses, "properties": {"plan": "old"}}, knows]
    decisions = [{**decision, "status": "active"}]
    facts = {"entities": entities, "relations": relations, "preferences": [pref, liked], "decisions": decisions}
    run(g.insert.facts(facts))
    old = run(g.export_facts())
    assert run(g.insert.facts(old)).status == "unchanged"
    run(
        g.insert.facts(
            {
                "entities": [{**entities[0], "properties": {"note": "new"}}],
                "relations": [{**uses, "properties": {"plan": "new"}, "event_time": "2024-01-01"}],
                "preferences": [{**pref, "stance": "disinterest"}, {**liked, "strength": 0.9}],
                "decisions": [{**decision, "status": "reversed", "outcome_entity": "tool:my"}],
            }
        )
    )
    run(g.relations.end(relation_id("person:ann", "KNOWS", "tool:pg")))
    before = to_jsonable(run(g.export_facts()))

    late = run(g.insert.facts(old))
    exported = "after these facts were exported, so it"
    kept = {p.key: p.id for p in old.preferences}
    assert {(w.code, w.message) for w in late.warnings} == {
        ("stored_kept", message)
        for message in (
            f"entity person:ann was written {exported} keeps its stored properties",
            f"relation {relation_id('person:ann', 'USES', 'tool:pg')} was written {exported} keeps its stored properties",
            f"relation {relation_id('person:ann', 'KNOWS', 'tool:pg')} was retired {exported} stays retired",
            f"preference {kept['db']} was retired {exported} stays retired",
            f"preference {kept['editor']} was written {exported} keeps its stored strength",
            f"decision {late.decisions[0].id} was written {exported} keeps its stored outcome_entity, status",
        )
    }
    assert late.status == "unchanged"
    assert {**to_jsonable(run(g.export_facts())), "exported_at": None} == {**before, "exported_at": None}
    run(g.insert.facts(old.model_copy(update={"exported_at": None})))
    assert run(g.decisions.get(late.decisions[0].id)).status == "active"


def test_export_facts_is_a_typed_extraction_that_dumps_only_the_fields_each_record_sets(capsys):
    facts = run(_filled().export_facts())
    assert isinstance(facts, ExportFacts) and isinstance(facts, Extraction)
    ann = next(r for r in facts.relations if r.id == ANN_ACME)
    assert isinstance(ann, RelationInput) and ann.event_time == utc(2020)
    assert [c.by for c in ann.certifications] == ["alice", "bob"]
    dumped = facts.model_dump(mode="json")
    assert dumped["entities"][0] == {"id": "company:acme", "type": "Company", "name": "Acme"}
    assert json.loads(facts.model_dump_json()) == dumped == to_jsonable(facts)
    assert ExportFacts.model_validate(dumped).model_dump(mode="json") == dumped


def test_inserted_certifications_start_a_new_relation_and_leave_a_stored_one_alone():
    g = fresh_graph("export_cert")
    held = [{"by": "ann", "at": "2024-01-01T00:00:00Z", "until": "2024-02-01T00:00:00Z"}]
    held.append({"by": "bob", "at": "2024-02-01T00:00:00Z"})
    rel = {"from_entity": "t:a", "type": "KNOWS", "to_entity": "t:b", "certifications": held}
    run(g.insert.facts({"entities": [{"type": "T", "name": "A"}, {"type": "T", "name": "B"}], "relations": [rel]}))
    stored = run(g.relations.get(relation_id("t:a", "KNOWS", "t:b")))
    assert (stored.certified_by, stored.certified_at.isoformat()) == ("bob", "2024-02-01T00:00:00+00:00")
    run(g.insert.facts({"relations": [{**rel, "certifications": held[:1]}]}))
    assert run(g.relations.get(stored.id)).certifications == stored.certifications
    with pytest.raises(ValidationError, match="certification by must be a non-empty string"):
        run(g.insert.facts({"relations": [{**rel, "certifications": [{"by": " ", "at": "2024-01-01T00:00:00Z"}]}]}))
    with pytest.raises(ValidationError, match="^certification at must be a datetime or ISO 8601 text$"):
        run(g.insert.facts({"relations": [{**rel, "certifications": [{"by": "ann"}]}]}))
    with pytest.raises(ValidationError, match="^certification at must not be in the future$"):
        run(g.insert.facts({"relations": [{**rel, "certifications": [{"by": "ann", "at": "2999-01-01T00:00:00Z"}]}]}))


def test_cli_exports_to_stdout_or_a_file_that_insert_facts_reads(capsys, tmp_path):
    g = _filled()
    out = to_jsonable(run(g.export_facts()))
    first = cli(g, ["export", "facts"], capsys)
    assert {**first, "exported_at": None} == {**out, "exported_at": None}
    path = str(tmp_path / "facts.json")
    counts = {"entities": 4, "relations": 4, "preferences": 1, "decisions": 1}
    assert cli(g, ["export", "facts", path], capsys) == {"file": path, **counts}
    text = (tmp_path / "facts.json").read_text(encoding="utf-8")
    assert text == dumps({**out, "exported_at": json.loads(text)["exported_at"]}) + "\n"
    back = _graph("export_cli")
    cli(back, ["insert", "facts", path, "--placeholders"], capsys)
    copied = cli(back, ["export", "facts"], capsys)
    assert copied["exported_at"] > out["exported_at"]
    assert {**copied, "exported_at": None} == {**out, "exported_at": None}
    with pytest.raises(ValidationError, match=f"^cannot write the facts to {str(tmp_path)!r}: is a directory$") as bad:
        cli(g, ["export", "facts", str(tmp_path)], capsys)
    assert bad.value.field == "file"
