import json

import pytest
from helpers import cli, fresh_graph, mcp_session, run, unique_ns

from selfgraph import ValidationError, check_citations

FACTS = {
    "entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}],
    "relations": [
        {"from_entity": "person:ann", "type": "CEO_OF", "to_entity": "company:acme", "properties": {"since": 2019}}
    ],
}


def _graph():
    g = fresh_graph("cite")
    run(g.insert.facts(FACTS))
    run(g.insert.text("Acme hired 40 engineers.", source_id="note"))
    return g


def test_numbered_retrieve_numbers_every_record_and_lists_evidence():
    g = _graph()
    plain = run(g.retrieve("Ann Acme engineers"))
    assert plain.evidence is None and "evidence" not in plain.model_dump()
    result = run(g.retrieve("Ann Acme engineers", numbered=True))
    lines = result.context.split("\n")
    assert lines[0] == "SOURCE #1 | Acme hired 40 engineers."
    assert [r.n for r in result.evidence] == list(range(1, len(lines) + 1))
    assert [line.split(" | ", 1)[1] for line in lines] == [r.text for r in result.evidence]
    first = result.evidence[0]
    assert first.kind == "passage" and first.id.startswith("sv:") and ":chunk:" in first.id
    kinds = {r.kind: r.id for r in result.evidence}
    assert kinds["entity"] in {"person:ann", "company:acme"} and kinds["relation"].startswith("relation:")
    assert plain.context == "\n".join(line.replace(f" #{i + 1} |", " |") for i, line in enumerate(lines))
    later = run(g.retrieve("Acme engineers", numbered=7))
    assert later.evidence[0].n == 7 and later.context.startswith("SOURCE #7 | ")
    assert run(g.retrieve("Ann", numbered=True, budget_tokens=1)).evidence == []
    for bad, message in ((0, "numbered must be >= 1, got 0"), ("1", "numbered must be an integer, got string")):
        with pytest.raises(ValidationError, match=message):
            run(g.retrieve("Ann", numbered=bad))


def test_check_citations_reports_unknown_uncited_and_unsupported():
    g = _graph()
    result = run(g.retrieve("Ann Acme engineers", numbered=True))
    ceo = next(r.n for r in result.evidence if "CEO_OF" in r.text)
    answer = f"Ann is CEO of Acme [{ceo}]. Acme hired 40 engineers.[1]\nIt is in Berlin [1, 9]! Bob runs it [1]. Yes."
    report = run(g.check_citations(answer, result))
    assert report.model_dump() == {
        "ok": False,
        "unknown": [9],
        "uncited": ["Yes."],
        "unsupported": [
            {"sentence": "It is in Berlin [1, 9]!", "cited": [1, 9], "missing": ["Berlin"]},
            {"sentence": "Bob runs it [1].", "cited": [1], "missing": ["Bob"]},
        ],
    }
    good = f"Ann leads Acme since 2019 [{ceo}].\n\nAcme has 40 engineers [1]."
    assert check_citations(good, result).ok
    assert check_citations(good, json.loads(result.model_dump_json())).ok
    assert check_citations(good, result.evidence).ok
    assert check_citations(good, run(g.retrieve("Ann"))).unknown == [1, ceo]
    with pytest.raises(ValidationError, match="evidence must be a retrieve result") as err:
        check_citations(good, [{"n": "1", "text": "x"}])
    assert err.value.field == "evidence"
    with pytest.raises(ValidationError, match="answer must be a string, got null"):
        check_citations(None, [])


def test_cli_retrieve_numbered_and_check_citations(capsys, tmp_path):
    g = _graph()
    printed = cli(g, ["retrieve", "Ann", "Acme", "--numbered"], capsys)
    evidence = tmp_path / "evidence.json"
    evidence.write_text(json.dumps(printed))
    answer = tmp_path / "answer.txt"
    answer.write_text("Acme hired 40 engineers [1]. Globex did too [1].")
    report = cli(None, ["check-citations", str(answer), "--evidence", str(evidence)], capsys)
    assert report["unsupported"] == [{"sentence": "Globex did too [1].", "cited": [1], "missing": ["Globex"]}]


def test_mcp_numbering_continues_across_retrieves_and_resets_on_namespace_switch():
    with mcp_session(prefix="cite") as srv:
        run(srv.insert_facts(FACTS))
        first = run(srv.retrieve("Ann", numbered=True))["evidence"]
        second = run(srv.retrieve("Acme", numbered=True))["evidence"]
        assert "evidence" not in run(srv.retrieve("Acme"))
        assert [r["n"] for r in first + second] == list(range(1, len(first) + len(second) + 1))
        last = next(r["n"] for r in second if "CEO_OF" in r["text"])
        assert run(srv.check_citations(f"Ann leads Acme [{last}]."))["ok"] is True
        run(srv.use_namespace(unique_ns("cite-other")))
        assert run(srv.check_citations(f"Ann leads Acme [{last}]."))["unknown"] == [last]


def test_check_citations_exits_1_when_not_ok_and_an_empty_answer_is_not_ok(capsys, tmp_path):
    from selfgraph.cli import main

    evidence = {"evidence": [{"n": 1, "text": "Ann Lee is the CEO of Acme."}]}
    assert [check_citations(text, evidence).ok for text in ("", " \n ", "[1]")] == [False, False, False]
    path, answer = tmp_path / "evidence.json", tmp_path / "answer.txt"
    path.write_text(json.dumps(evidence))
    for text, code in (("Ann Lee is the CEO of Acme [1].", 0), ("Ann Lee is the CEO of Globex [1].", 1), ("", 1)):
        answer.write_text(text)
        assert main(["check-citations", str(answer), "--evidence", str(path)]) == code
        assert json.loads(capsys.readouterr().out)["ok"] is (code == 0)
