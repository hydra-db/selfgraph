import json

import pytest
from helpers import fresh_graph, json_file, kuzu_main, mcp_session, run

from selfgraph import ValidationError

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
