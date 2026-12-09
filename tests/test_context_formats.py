import json

import pytest
from helpers import fresh_graph, kuzu_main, mcp_session, run

from selfgraph import ValidationError
from selfgraph.extraction.chunking import count_tokens


def test_context_formats_share_records_and_trust_labels():
    graph = fresh_graph("context-formats")
    names = ["Ada", *(f"Leaf {i}" for i in range(49))]
    run(
        graph.insert.facts(
            {
                "entities": [{"type": "Thing", "name": n} for n in ["Hub", *names]],
                "relations": [
                    {
                        "id": f"relation:has-{i}",
                        "from_entity": "thing:hub",
                        "type": "HAS",
                        "to_entity": f"thing:{n.lower()}",
                    }
                    for i, n in enumerate(names)
                ],
            }
        )
    )
    relation_id = "relation:has-0"
    run(graph.relations.certify(relation_id, by="reviewer"))

    def retrieve(**options):
        return run(graph.retrieve(entity_ids=["thing:ada"], depth=1, skip_hubs=True, numbered=3, **options))

    prompt = retrieve()
    assert (
        prompt.context
        == "GRAPH [certified] (via hub) #3 | Hub -[HAS]-> Ada\nGRAPH #4 | Ada [Thing]\nGRAPH #5 | Hub [Thing]"
    )
    assert retrieve(context_format="prompt").context == prompt.context
    assert retrieve(context_format="compact").context == " || ".join(prompt.context.splitlines())
    assert retrieve(context_format="markdown").context == "\n".join(
        f"- ` {line} `" for line in prompt.context.splitlines()
    )

    structured = retrieve(context_format="json")
    records = json.loads(structured.context)
    assert records == [r.model_dump() for r in structured.context_records]
    assert structured.context_records == prompt.context_records
    assert structured.evidence == prompt.evidence
    assert records[0] == {
        "kind": "relation",
        "id": relation_id,
        "text": "Hub -[HAS]-> Ada",
        "labels": ["certified", "via_hub"],
        "n": 3,
    }
    assert retrieve(
        context_format=lambda data: f"{data.subgraph.relations[0].id}:{','.join(data.records[0].labels)}"
    ).context == (f"{relation_id}:certified,via_hub")
    assert json.loads(retrieve(context_format="json", budget_tokens=1).context) == []


def test_entity_records_carry_aliases_and_properties():
    graph = fresh_graph("context-entity-details")
    entity = {"type": "Person", "name": "Ann", "aliases": ["Annie"], "properties": {"title": "CTO"}}
    run(graph.insert.facts({"entities": [entity]}))
    line = "Ann [Person] (aka Annie) {title=CTO}"
    assert run(graph.retrieve("what is Ann's title")).context == f"GRAPH | {line}"
    records = json.loads(run(graph.retrieve("what is Ann's title", context_format="json")).context)
    assert records == [{"kind": "entity", "id": "person:ann", "text": line, "labels": [], "n": None}]
    tight = run(graph.retrieve("what is Ann's title", budget_tokens=5))
    assert count_tokens(tight.context) <= 5
    assert tight.context_records == []
    trimmed = run(graph.retrieve("what is Ann's title", budget_tokens=16, context_format="markdown"))
    assert (trimmed.context, trimmed.context_records, trimmed.reason) == ("", [], "no_visible_context")


def test_every_builtin_format_stays_within_the_budget():
    graph = fresh_graph("context-format-budget")
    people = [{"type": "Person", "name": f"Person {i}", "properties": {"title": "engineer"}} for i in range(60)]
    works = [{"from_entity": f"person:person-{i}", "type": "WORKS_AT", "to_entity": "company:acme"} for i in range(60)]
    run(graph.insert.facts({"entities": [{"type": "Company", "name": "Acme"}, *people], "relations": works}))
    for budget in (100, 500):
        for format in ("prompt", "compact", "markdown", "json"):
            result = run(
                graph.retrieve("who works at Acme", budget_tokens=budget, numbered=True, context_format=format)
            )
            assert count_tokens(result.context) <= budget, (format, budget)
            assert [e.n for e in result.evidence] == [r.n for r in result.context_records]
            assert result.context_records
        structured = run(graph.retrieve("who works at Acme", budget_tokens=budget, context_format="json"))
        assert json.loads(structured.context) == [r.model_dump() for r in structured.context_records]


def test_best_seed_record_survives_a_tight_budget():
    graph = fresh_graph("context-best-seed")
    text = (
        "NaviOS data is encrypted at rest with keys held in Orbitly's key vault. The security lead is Rashid Haddad, "
        "who joined from Lumen Optics. Rashid Haddad runs the annual SOC 2 audit with the firm Aldermere Audit."
    )
    rashid = {"type": "Person", "name": "Rashid Haddad", "properties": {"title": "Security Lead"}}
    names = [("Company", "Orbitly"), ("Company", "Lumen Optics"), ("Company", "Aldermere Audit")]
    others = [{"type": t, "name": n} for t, n in [*names, ("Certification", "SOC 2"), ("Software", "NaviOS")]]
    links = [
        ("person:rashid-haddad", "WORKS_AT", "company:orbitly"),
        ("person:rashid-haddad", "FORMERLY_AT", "company:lumen-optics"),
        ("person:rashid-haddad", "RUNS_AUDIT", "certification:soc-2"),
        ("company:aldermere-audit", "AUDITS", "company:orbitly"),
        ("software:navios", "PROTECTED_BY", "certification:soc-2"),
    ]
    relations = [{"from_entity": a, "type": t, "to_entity": b} for a, t, b in links]
    run(graph.insert.text(text, source_id="security", facts={"entities": [rashid, *others], "relations": relations}))
    lines = run(graph.retrieve("who is the security lead", budget_tokens=120)).context.splitlines()
    assert lines[1] == "GRAPH | Rashid Haddad [Person] {title=Security Lead}"


def test_context_format_cli_mcp_and_validation(tmp_path, capsys):
    assert kuzu_main(tmp_path, "retrieve", "unknown", "--context-format", "json", "--context-only") == 0
    assert capsys.readouterr().out.strip() == "[]"
    assert kuzu_main(tmp_path, "retrieve", "unknown", "--context-format", "xml") == 2
    assert "context_format must be one of prompt, compact, markdown, json or a renderer" in capsys.readouterr().err
    with mcp_session("context-formats") as srv:
        assert run(srv.retrieve(query="unknown", context_format="json"))["context"] == "[]"
    graph = fresh_graph("context-format-validation")
    for format in ("xml", lambda _: 42):
        with pytest.raises(ValidationError) as exc:
            run(graph.retrieve("unknown", context_format=format))
        assert exc.value.field == "context_format"
