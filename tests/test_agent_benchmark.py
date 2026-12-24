import asyncio
import importlib
import json
import re
from pathlib import Path

import pytest
from helpers import FakeLLM

pytest.importorskip("kuzu")
pytest.importorskip("mcp")

import selfgraph.mcp.server as srv  # noqa: E402
import selfgraph.runtime  # noqa: E402
from selfgraph.extraction.extractor import EntitiesOut, RelationsOut  # noqa: E402

BENCH = Path(__file__).resolve().parents[1] / "benchmarks" / "agent"
GRAPH_LOOKUPS = {
    "Which team owns Ledgerline?": ("OWNS", "system:ledgerline"),
    "Who leads the Infrastructure team?": ("LEADS", "team:infrastructure"),
}
SEARCHES = {"Which team owns Ledgerline?": "Ledgerline", "Who leads the Infrastructure team?": "Infrastructure"}


def _bench(monkeypatch, name):
    monkeypatch.syspath_prepend(str(BENCH))
    monkeypatch.setattr(srv._state, "settings", srv._state.settings)
    return importlib.import_module(name)


def test_agent_benchmark_dataset_is_consistent(monkeypatch):
    documents = _bench(monkeypatch, "harness").load_documents()
    questions = json.loads((BENCH / "data" / "questions.json").read_text(encoding="utf-8"))
    facts = json.loads((BENCH / "data" / "facts.json").read_text(encoding="utf-8"))
    corpus = " ".join(d.text for d in documents).lower()
    kinds = {"lookup", "multi_hop", "connection", "impact", "temporal", "aggregation", "unanswerable"}

    assert len(documents) == 31 and all(d.date and d.title for d in documents)
    assert len(questions) == 38 and len({q["id"] for q in questions}) == len(questions)
    assert {q["kind"] for q in questions} == kinds and all(q["question"] and q["answer"] for q in questions)
    assert all(e["name"].lower() in corpus for e in facts["entities"])
    assert all(a.lower() in corpus for e in facts["entities"] for a in e.get("aliases", []))
    dates = {d.id: d.date for d in documents}
    assert all(r["event_time"] >= dates[r["evidence"][0]["source_id"]] for r in facts["relations"])


UNANSWERABLE_TERMS = (
    "velloran",
    "revenue",
    "mobile",
    "language",
    "written in",
    "inc-",
    "employee",
    "headcount",
    "staff",
)


def result_documents(path):
    return json.loads(path.read_text(encoding="utf-8"))["documents"]


def _reserved():
    facts = json.loads((BENCH / "data" / "facts.json").read_text(encoding="utf-8"))
    return facts, {name for e in facts["entities"] for name in [e["name"], *e.get("aliases", [])]}


def test_agent_benchmark_distractors_are_seeded_disjoint_and_consistent(monkeypatch):
    harness = _bench(monkeypatch, "harness")
    distractors = importlib.import_module("distractors")
    facts, reserved = _reserved()
    schema = json.loads((BENCH / "data" / "schema.json").read_text(encoding="utf-8"))
    docs, extra = distractors.generate(200, reserved)

    assert (docs, extra) == distractors.generate(200, reserved) and docs != distractors.generate(200, reserved, 7)[0]
    assert len(docs) == 200 and len({d for d, _ in docs}) == 200
    names = [e["name"] for e in extra["entities"]]
    assert len(names) == len(set(names)) == len({e["id"] for e in extra["entities"]})
    held = {t for name in reserved for t in distractors._tokens(name)}
    assert not {t for name in names for t in distractors._tokens(name)} & held
    corpus = "\n".join(text for _, text in docs).lower()
    assert not [n for n in reserved if re.search(rf"\b{re.escape(n.lower())}\b", corpus)]
    assert not [term for term in UNANSWERABLE_TERMS if term in corpus]

    texts = {d: harness.document(d, text) for d, text in docs}
    assert all(t.title and "2025-01-06" <= t.date <= "2025-08-29" and t.text.startswith("# ") for t in texts.values())
    by_id = {e["id"]: e for e in extra["entities"]}
    original = {e["id"] for e in facts["entities"]}
    types = {e["name"] for e in schema["entities"]}
    allowed = {(r["type"], f, t) for r in schema["relations"] for f in r["from"]["types"] for t in r["to"]["types"]}
    for r in extra["relations"]:
        source = texts[r["evidence"][0]["source_id"]]
        ends = (by_id[r["from_entity"]], by_id[r["to_entity"]])
        assert all(e["name"] in source.text for e in ends) and r["event_time"] >= source.date
        assert (r["type"], ends[0]["type"], ends[1]["type"]) in allowed and not original & {e["id"] for e in ends}
    assert {e["type"] for e in extra["entities"]} == types
    moved = [r["from_entity"] for r in extra["relations"] if r["type"] == "MEMBER_OF"]
    assert len(moved) > len(set(moved))

    few, few_facts = distractors.generate(23, reserved)
    assert [d for d, _ in few] == [d for d, _ in docs[:23]]
    cited = {k for r in few_facts["relations"] for k in (r["from_entity"], r["to_entity"])}
    assert cited == {e["id"] for e in few_facts["entities"]}
    assert {r["evidence"][0]["source_id"] for r in few_facts["relations"]} == {d for d, _ in few}


def test_agent_benchmark_adds_distractors_to_every_condition(tmp_path, monkeypatch):
    harness = _bench(monkeypatch, "harness")
    facts, reserved = _reserved()
    extra_docs, extra = importlib.import_module("distractors").generate(20, reserved)
    reader = FakeLLM()
    monkeypatch.setattr(selfgraph.runtime, "_build_llm", lambda s: reader if s.llm_model else None)
    options = harness.Options("fake/agent", "fake/judge", questions=1, repeats=1, distractors=20)
    setup = asyncio.run(harness.prepare(options))

    class Unsure:
        async def complete(self, model, messages, tools):
            reply = '{"verdict": "correct", "reason": "ok"}' if model == "fake/judge" else "I could not find it."
            return harness.Reply(reply, [])

    result = asyncio.run(harness.run_benchmark(setup, options, Unsure()))

    assert result["documents"] == 51 and [d.id for d in setup.documents[31:]] == [d for d, _ in extra_docs]
    assert result["graph"]["counts"]["entities"] == len(facts["entities"]) + len(extra["entities"])
    assert result["extracted"]["counts"]["sources"] == 51
    assert result["extracted"]["fidelity"]["gold_entities"] == len(facts["entities"]) + len(extra["entities"])
    prompts = [user for name, _, user in reader.calls if name == "_EntitiesOut"]
    assert all(any(text.splitlines()[0] in user for user in prompts) for _, text in extra_docs)
    assert all(harness.GROUP_PROMPT in p for p in setup.prompts.values())
    assert (
        harness.GROUP_PROMPT
        not in asyncio.run(harness.prepare(harness.Options("a", "b", distractors=0))).prompts["baseline"]
    )

    tools = harness.DocumentTools([harness.document(f"d{i:03d}", f"# T{i}\nDate: 2025-01-06\n") for i in range(255)])
    pages = [json.loads(asyncio.run(tools.call("list_documents", {"offset": o}))) for o in (0, 100, 200)]
    assert [len(p["documents"]) for p in pages] == [100, 100, 55] and pages[1]["documents"][0]["id"] == "d100"
    assert [(p["total"], p["next_offset"]) for p in pages] == [(255, 100), (255, 200), (255, None)]
    with pytest.raises(ValueError, match="offset"):
        asyncio.run(tools.call("list_documents", {"offset": -1}))


class ScriptedModel:
    def __init__(self, harness):
        """A chat client that plays a fixed tool-calling script per condition and grades by containment.

        @param harness (Any): the benchmark harness module, for its Reply and ToolCall types.
        """
        self.h = harness
        self.offered = {}
        self.systems = []

    def _reply(self, content=None, call=None, step=0, tokens=(100, 10)):
        calls = [self.h.ToolCall(f"call-{step}", call[0], json.dumps(call[1]))] if call else []
        return self.h.Reply(content, calls, input_tokens=tokens[0], output_tokens=tokens[1])

    def _grade(self, messages):
        text = messages[1]["content"]
        gold = text.split("Gold answer: ", 1)[1].split("\n", 1)[0]
        answer = text.split("Answer to grade: ", 1)[1]
        verdict = "correct" if answer.lower() in gold.lower() else "wrong"
        return self._reply('Grade:\n{"verdict": "' + verdict + '", "reason": "compared"}', tokens=(50, 5))

    async def complete(self, model, messages, tools):
        if model == "fake/judge":
            return self._grade(messages)
        names = [t["function"]["name"] for t in tools]
        condition = "graph" if "retrieve" in names else "baseline"
        self.systems.append(messages[0]["content"])
        self.offered[condition] = names
        question = messages[1]["content"]
        results = [m["content"] for m in messages if m["role"] == "tool"]
        step = len(results)
        if condition == "baseline":
            if step == 0:
                return self._reply(call=("search_documents", {"pattern": SEARCHES[question]}), step=step)
            if step == 1:
                first = json.loads(results[0])["hits"][0]["id"]
                return self._reply(call=("read_document", {"id": first}), step=step)
            return self._reply("I could not find it in the documents.")
        rel_type, target = GRAPH_LOOKUPS[question]
        if step == 0:
            return self._reply(call=("get_entity", {"id": "nope"}), step=step)
        if step == 1:
            return self._reply(call=("check_answerable", {"question": question}), step=step)
        if step == 2:
            return self._reply(call=("list_relations", {"type": rel_type, "to_entity": target}), step=step)
        if step == 3:
            source = json.loads(results[2])["items"][0]["from_entity"]
            return self._reply(call=("get_entity", {"id": source}), step=step)
        return self._reply(json.loads(results[3])["name"])


def test_agent_benchmark_offers_only_read_only_server_tools(monkeypatch):
    harness = _bench(monkeypatch, "harness")
    monkeypatch.setattr(srv._state, "settings", srv.settings_from_env(tools="all"))
    listed = asyncio.run(srv.build_server().list_tools())
    read_only = {t.name for t in listed if t.annotations and t.annotations.read_only_hint}

    tools = asyncio.run(harness.GraphTools.open()).names

    assert set(tools) == read_only - harness.STATEFUL_TOOLS
    assert {"retrieve", "neighbors", "find_path", "find_entities", "graph_diff", "run_cypher"} <= set(tools)
    assert not {"insert_facts", "insert_text", "delete_entity", "maintenance_prune", "certify_relation"} & set(tools)
    monkeypatch.setattr(harness, "STATEFUL_TOOLS", frozenset({"neighbors"}))
    assert "neighbors" not in asyncio.run(harness.GraphTools.open()).names


def test_agent_benchmark_estimate_stops_before_any_model_call(tmp_path, monkeypatch, capsys):
    bench = _bench(monkeypatch, "run")

    class NoCalls:
        async def complete(self, model, messages, tools):
            raise AssertionError("the estimate must not call a model")

    argv = ["--model", "fake/agent", "--price", "1,10", "--estimate", "--results", str(tmp_path)]

    assert bench.main(argv, client=NoCalls()) == 0
    captured = capsys.readouterr()
    out = captured.out
    assert "| baseline |" in out and "| graph |" in out and "| judge |" in out
    assert "Estimated total:" in out and "for the priced rows" not in out
    assert not list(tmp_path.iterdir())
    assert captured.err.startswith("warning: the judge is the agent model")

    def output_tokens(text):
        return int(next(line for line in text.splitlines() if line.startswith("| baseline |")).split("|")[3])

    assert bench.main([*argv, "--repeats", "1"], client=NoCalls()) == 0
    once = output_tokens(capsys.readouterr().out)
    assert output_tokens(out) == 3 * once


BOGUS = ("Harbor", "DEPENDS_ON", "Keyring")


def gold_reader(harness):
    """A fake extraction LLM that reads each document's gold facts back, except REPORTS_TO, plus one wrong relation.

    @param harness (Any): the benchmark harness module, for the documents.
    @return (FakeLLM): the fake LLM.
    """
    facts = json.loads((BENCH / "data" / "facts.json").read_text(encoding="utf-8"))
    by_id = {e["id"]: e for e in facts["entities"]}
    titles = {"\n".join(d.text.splitlines()[:2]): d.id for d in harness.load_documents()}

    def stated(user):
        source = next(doc for title, doc in titles.items() if title in user)
        kept = [r for r in facts["relations"] if r["evidence"][0]["source_id"] == source and r["type"] != "REPORTS_TO"]
        return [(by_id[r["from_entity"]]["name"], r["type"], by_id[r["to_entity"]]["name"]) for r in kept] + [BOGUS]

    def entities(system, user):
        named = {n for triple in stated(user) for n in (triple[0], triple[2])}
        found = [e for e in facts["entities"] if e["name"] in user or e["name"] in named]
        return EntitiesOut(
            entities=[{"type": e["type"], "name": e["name"], "aliases": e.get("aliases")} for e in found]
        )

    def relations(system, user):
        return RelationsOut(relations=[{"from_name": a, "type": t, "to_name": b} for a, t, b in stated(user)])

    return FakeLLM({"_EntitiesOut": entities, "_RelationsOut": relations})


def test_agent_benchmark_runs_every_condition_and_reports(tmp_path, monkeypatch, capsys):
    bench = _bench(monkeypatch, "run")
    harness = importlib.import_module("harness")
    model = ScriptedModel(harness)
    reader, models = gold_reader(harness), []
    monkeypatch.setattr(
        selfgraph.runtime, "_build_llm", lambda s: models.append(s.llm_model) or (reader if s.llm_model else None)
    )
    argv = ["--model", "fake/agent", "--judge", "fake/judge", "--questions", "2", "--results", str(tmp_path)]
    argv += ["--price", "1,10", "--judge-price", "2,20", "--audit", "4", "--distractors", "0"]

    assert bench.main(argv, client=model) == 0

    [path] = tmp_path.glob("*.json")
    assert result_documents(path) == 31 and "other companies" not in model.systems[0]
    [audit] = tmp_path.glob("*-audit.md")
    assert audit.name == path.stem + "-audit.md"
    rows = [line for line in audit.read_text(encoding="utf-8").splitlines() if line.startswith("| ") and "#" in line]
    assert len(rows) == 4 and all(row.endswith("| |") for row in rows)
    result = json.loads(path.read_text(encoding="utf-8"))
    assert list(dict.fromkeys(r["condition"] for r in result["runs"])) == ["baseline", "graph", "extracted"]
    facts = json.loads((BENCH / "data" / "facts.json").read_text(encoding="utf-8"))
    assert result["graph"]["counts"]["entities"] == len(facts["entities"])
    tools = result["graph"]["tools"]
    documents = ["list_documents", "read_document", "search_documents"]
    assert model.offered == {"baseline": documents, "graph": documents + tools}

    graph_runs = [r for r in result["runs"] if r["condition"] == "graph"]
    assert [r["answer"] for r in graph_runs] == ["Payments"] * 3 + ["Ines Duarte"] * 3
    assert [r["attempt"] for r in graph_runs] == [1, 2, 3, 1, 2, 3]
    extracted_runs = [r for r in result["runs"] if r["condition"] == "extracted"]
    assert [r["answer"] for r in extracted_runs] == [r["answer"] for r in graph_runs]
    assert set(models) == {None, "fake/agent"} and result["extracted"]["tools"] == tools

    gold = {(r["from_entity"], r["type"], r["to_entity"]) for r in facts["relations"]}
    kept = {t for t in gold if t[1] != "REPORTS_TO"}
    extracted = result["extracted"]
    assert extracted["fidelity"] == {
        "gold_entities": len(facts["entities"]),
        "extracted_entities": len(facts["entities"]),
        "entity_recall": 1.0,
        "gold_relations": len(gold),
        "extracted_relations": len(kept) + 1,
        "relation_precision": round(len(kept) / (len(kept) + 1), 4),
        "relation_recall": round(len(kept) / len(gold), 4),
    }
    assert extracted["warnings"] == 5 and extracted["seconds"] > 0
    calls = graph_runs[0]["tool_calls"]
    assert [c["name"] for c in calls] == ["get_entity", "check_answerable", "list_relations", "get_entity"]
    assert [c["ok"] for c in calls] == [False, True, True, True]
    assert json.loads(calls[0]["error"])["code"] == "invalid_argument"
    baseline_runs = [r for r in result["runs"] if r["condition"] == "baseline"]
    assert [c["name"] for c in baseline_runs[0]["tool_calls"]] == ["search_documents", "read_document"]

    graph, baseline = result["summary"]["graph"], result["summary"]["baseline"]
    assert (graph["correct"], graph["accuracy"], baseline["wrong"], baseline["accuracy"]) == (6, 1.0, 6, 0.0)
    assert (graph["accuracy_ci"], baseline["accuracy_ci"], graph["kinds"]) == ([1.0, 1.0], [0.0, 0.0], {"lookup": 1.0})
    tokens = ("input_tokens", "output_tokens", "tool_calls", "tool_errors")
    assert [graph[k] for k in tokens] == [3000, 300, 24, 6]
    assert [baseline[k] for k in tokens] == [1800, 180, 12, 0]
    assert graph["cost"] == pytest.approx(0.006) and graph["cost_complete"] is True
    assert baseline["cost"] == pytest.approx(0.0036) and graph["judge_cost"] == pytest.approx(0.0012)
    assert graph["failures"] == baseline["failures"] == 0 and graph["p95_seconds"] > 0
    paired = {"questions": 2, "better": 2, "worse": 0, "tied": 0, "accuracy_difference": 1.0}
    paired["difference_ci"] = [1.0, 1.0]
    assert result["paired"] == {"graph": paired, "extracted": paired}

    captured = capsys.readouterr()
    out = captured.out
    assert out.index("| Estimate |") < out.index("| Condition |") and not captured.err
    assert "| graph | 6 | 1.00 | [1.00, 1.00] | 6 | 0 | 0 | 0 |" in out
    assert "| 3000 | 300 | 0.0060 | 24 | 6 | 0 |" in out
    assert "| lookup | 0.00 | 1.00 |" in out and "| graph | 2 | 2 | 0 | 0 | 1.00 | [1.00, 1.00] |" in out
    assert "Judge: 900 input tokens, 90 output tokens, 0.0036 USD." in out and "| extract |" in out
    assert f"Graph (extracted): built in {extracted['seconds']:.2f} s" in out
    assert f"relation precision {round(len(kept) / (len(kept) + 1), 2):.2f}" in out
    assert f"{len(facts['entities'])} entities" in out and f"{len(tools)} read-only tools" in out
    assert f"results: {path}" in out and f"audit: {audit}" in out


def _run(condition, question, kind, verdict, attempt=1):
    usage = {"input_tokens": 0, "output_tokens": 0, "cost": 0.0, "calls": 1}
    record = {"condition": condition, "question_id": question, "kind": kind, "attempt": attempt, "verdict": verdict}
    extra = {"seconds": 1.0, "failure": None, "tool_calls": [], "usage": usage, "judge_usage": usage}
    return {**record, **extra, "answer": f"{question} answer", "reason": "ok"}


def test_agent_benchmark_pairs_conditions_per_question_with_seeded_intervals(monkeypatch):
    scoring = _bench(monkeypatch, "scoring")
    verdicts = {
        "q1": ("lookup", ["correct", "wrong"], ["correct", "correct"]),
        "q2": ("lookup", ["wrong", "wrong"], ["partial", "wrong"]),
        "q3": ("temporal", ["correct", "correct"], ["wrong", "wrong"]),
        "q4": ("temporal", ["partial", "wrong"], ["wrong", "partial"]),
    }
    runs = [
        _run(condition, q, kind, verdict, attempt)
        for q, (kind, base, graph) in verdicts.items()
        for condition, row in (("baseline", base), ("graph", graph))
        for attempt, verdict in enumerate(row, 1)
    ]

    paired = scoring.compare(runs, ["baseline", "graph"])["graph"]
    summary = scoring.summarize(runs, ["baseline", "graph"])

    assert (paired["better"], paired["worse"], paired["tied"]) == (2, 1, 1)
    assert paired["accuracy_difference"] == pytest.approx(-0.125)
    low, high = paired["difference_ci"]
    assert low < paired["accuracy_difference"] < high
    assert paired == scoring.compare(list(reversed(runs)), ["baseline", "graph"])["graph"]
    assert summary["graph"]["kinds"] == {"lookup": 0.5, "temporal": 0.0}
    assert summary["baseline"]["kinds"] == {"lookup": 0.25, "temporal": 0.5}
    assert summary["graph"]["accuracy_ci"] == scoring.bootstrap([1.0, 0.0, 0.0, 0.0])
    assert scoring.compare(runs, ["graph"]) == {}

    questions = [{"id": q, "question": f"What is {q}? a|b", "answer": f"gold\n{q}"} for q in verdicts]
    audit = scoring.audit_markdown(runs, questions, 5)
    assert audit == scoring.audit_markdown(runs, questions, 5)
    rows = [line for line in audit.splitlines() if " #" in line]
    assert len(rows) == 5 and len({r.split(" | ")[0] for r in rows}) == 5
    assert all("a\\|b" in r and r.endswith("| |") for r in rows)


def test_agent_benchmark_fidelity_counts_each_unmatched_relation(monkeypatch):
    scoring = _bench(monkeypatch, "scoring")
    facts = {
        "entities": [{"id": "person:a", "name": "Ada"}, {"id": "person:b", "name": "Bo"}],
        "relations": [{"from_entity": "person:a", "type": "KNOWS", "to_entity": "person:b"}],
    }
    entities = [{"id": "e1", "name": "Ada"}, {"id": "e2", "name": "Bo"}]
    entities += [{"id": f"x{i}", "name": f"Stranger {i}"} for i in range(16)]
    relations = [{"from_entity": "e1", "type": "KNOWS", "to_entity": "e2"}]
    relations += [{"from_entity": f"x{2 * i}", "type": "KNOWS", "to_entity": f"x{2 * i + 1}"} for i in range(8)]

    result = scoring.fidelity(facts, entities, relations)

    assert (result["extracted_relations"], result["relation_precision"]) == (9, round(1 / 9, 4))
    assert result["relation_recall"] == 1.0


def test_agent_benchmark_extraction_failure_stops_before_any_agent_call(tmp_path, monkeypatch, capsys):
    bench = _bench(monkeypatch, "run")
    failing = FakeLLM({"_EntitiesOut": RuntimeError("provider 401")})
    monkeypatch.setattr(selfgraph.runtime, "_build_llm", lambda s: failing if s.llm_model else None)

    class Counting:
        calls = 0

        async def complete(self, model, messages, tools):
            Counting.calls += 1
            raise AssertionError("no agent or judge call may run before extraction succeeds")

    argv = ["--model", "fake/agent", "--judge", "fake/judge", "--questions", "1", "--repeats", "1"]
    argv += ["--price", "1,1", "--judge-price", "1,1", "--results", str(tmp_path)]

    assert bench.main(argv, client=Counting()) == 1
    assert Counting.calls == 0
    assert "extraction failed" in capsys.readouterr().err


def test_agent_benchmark_readme_tables_have_full_and_unique_rows():
    rows = [*(BENCH / "README.md").read_text(encoding="utf-8").splitlines(), ""]
    short, table = [], []
    for line in rows:
        if line.startswith("|"):
            table.append(line)
            continue
        if table:
            width = table[0].count("|")
            short += [row for row in table if row.count("|") != width]
            firsts = [row.split("|")[1].strip() for row in table[2:]]
            short += sorted({first for first in firsts if firsts.count(first) > 1})
        table = []
    assert short == []
