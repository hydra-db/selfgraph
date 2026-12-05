import json

import pytest
from helpers import fresh_graph, kuzu_main, mcp_session, run

from selfgraph import ValidationError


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
