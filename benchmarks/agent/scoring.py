from __future__ import annotations

import json
import math
import random
import re
import statistics
from typing import Any

VERDICTS = ("correct", "partial", "wrong")
SCORES = {"correct": 1.0, "partial": 0.5}
BOOTSTRAP_SAMPLES = 2000
BOOTSTRAP_SEED = 20250901
AUDIT_SEED = 20250902
_OBJECT = re.compile(r"\{.*\}", re.DOTALL)

JUDGE_PROMPT = """You grade an answer to a question about a fictional company against a gold answer.

Rubric:
- correct: the answer states every fact the gold answer requires and nothing that contradicts it. Wording, order,
  and extra detail that does not contradict the gold answer do not matter.
- partial: the answer gets some required facts right but misses others, or hedges between a right and a wrong
  answer.
- wrong: the answer is missing, contradicts the gold answer, or names the wrong entity.

When the gold answer says the documents do not hold the answer, the answer is correct only if it says it could not
find the information. Any specific value given as the answer is wrong.

Reply with one JSON object and nothing else: {"verdict": "correct" | "partial" | "wrong", "reason": "<one sentence>"}"""


async def judge(client: Any, model: str, question: dict[str, Any], answer: str) -> dict[str, Any]:
    """Ask the judge model to grade one answer with the fixed rubric.

    @param client (Any): the chat client.
    @param model (str): the judge model name.
    @param question (dict[str, Any]): the question with its gold answer.
    @param answer (str): the agent's answer.
    @return (dict[str, Any]): the verdict, a reason, and the judge reply; raises ValueError with no valid verdict.
    """
    user = f"Question: {question['question']}\nGold answer: {question['answer']}\nAnswer to grade: {answer}"
    messages = [{"role": "system", "content": JUDGE_PROMPT}, {"role": "user", "content": user}]
    reply = await client.complete(model, messages, [])
    found = _OBJECT.search(reply.content or "")
    try:
        parsed = json.loads(found.group(0)) if found else {}
    except json.JSONDecodeError:
        parsed = {}
    verdict = str(parsed.get("verdict", "")).strip().lower() if isinstance(parsed, dict) else ""
    if verdict not in VERDICTS:
        raise ValueError(f"judge reply has no verdict: {(reply.content or '')[:200]!r}")
    return {"verdict": verdict, "reason": str(parsed.get("reason", "")), "reply": reply}


def _cost(usages: list[dict[str, Any]]) -> dict[str, Any]:
    """Sum the cost of some usages, noting whether every call had a price.

    @param usages (list[dict[str, Any]]): usage records with a cost, None when a call had no price.
    @return (dict[str, Any]): the summed known cost and whether it covers every call.
    """
    known = [u["cost"] for u in usages if u["cost"] is not None]
    return {"cost": round(sum(known), 6), "cost_complete": len(known) == len(usages)}


def _normal(name: str) -> str:
    """Normalize a name for matching: lower case, single spaces.

    @param name (str): the name.
    @return (str): the normalized name.
    """
    return " ".join(name.lower().split())


def _ratio(part: int, whole: int) -> float | None:
    """Divide, or give None for an empty whole.

    @param part (int): the numerator.
    @param whole (int): the denominator.
    @return (float | None): the rounded ratio.
    """
    return round(part / whole, 4) if whole else None


def fidelity(facts: dict[str, Any], entities: list[dict[str, Any]], relations: list[dict[str, Any]]) -> dict[str, Any]:
    """Compare an extracted graph with the gold facts by entity names and aliases.

    @param facts (dict[str, Any]): the gold facts, with entities and relations.
    @param entities (list[dict[str, Any]]): the extracted entities, with id, name, and aliases.
    @param relations (list[dict[str, Any]]): the extracted relations, retired ones included.
    @return (dict[str, Any]): entity recall, and relation precision and recall over (from, type, to) triples mapped
        through the gold names; an extracted relation with an endpoint no gold name matches counts as wrong, once
        per distinct unmatched endpoint pair.
    """
    gold_names = {}
    for entity in facts["entities"]:
        for name in [entity["name"], *entity.get("aliases", [])]:
            gold_names.setdefault(_normal(name), entity["id"])
    matched = {}
    for entity in entities:
        names = [entity["name"], *(entity.get("aliases") or [])]
        found = next((gold_names[_normal(n)] for n in names if _normal(n) in gold_names), None)
        if found is not None:
            matched[entity["id"]] = found
    gold = {(r["from_entity"], r["type"], r["to_entity"]) for r in facts["relations"]}
    extracted = {
        (
            matched.get(r["from_entity"], ("unmatched", r["from_entity"])),
            r["type"],
            matched.get(r["to_entity"], ("unmatched", r["to_entity"])),
        )
        for r in relations
    }
    hits = len(gold & extracted)
    return {
        "gold_entities": len(facts["entities"]),
        "extracted_entities": len(entities),
        "entity_recall": _ratio(len(set(matched.values())), len(facts["entities"])),
        "gold_relations": len(gold),
        "extracted_relations": len(extracted),
        "relation_precision": _ratio(hits, len(extracted)),
        "relation_recall": _ratio(hits, len(gold)),
    }


def _per_question(runs: list[dict[str, Any]], condition: str, value: Any) -> dict[str, float]:
    """Average a value over each question's runs under one condition.

    @param runs (list[dict[str, Any]]): the run records.
    @param condition (str): the condition.
    @param value (Callable[[dict[str, Any]], float]): the value of one run.
    @return (dict[str, float]): question id to its mean value.
    """
    grouped: dict[str, list[float]] = {}
    for run in runs:
        if run["condition"] == condition:
            grouped.setdefault(run["question_id"], []).append(value(run))
    return {question: statistics.fmean(values) for question, values in grouped.items()}


def _correct(run: dict[str, Any]) -> float:
    """Score a run 1 when correct, else 0.

    @param run (dict[str, Any]): the run record.
    @return (float): 1.0 or 0.0.
    """
    return float(run["verdict"] == "correct")


def _score(run: dict[str, Any]) -> float:
    """Score a run 1 when correct, 0.5 when partial, else 0.

    @param run (dict[str, Any]): the run record.
    @return (float): the score.
    """
    return SCORES.get(run["verdict"], 0.0)


def bootstrap(values: list[float]) -> list[float] | None:
    """Give the 95% interval of a mean by resampling the values, one per question, with a fixed seed.

    @param values (list[float]): one value per question.
    @return (list[float] | None): the low and high bounds, or None with no values.
    """
    if not values:
        return None
    rng = random.Random(BOOTSTRAP_SEED)
    means = sorted(statistics.fmean(rng.choices(values, k=len(values))) for _ in range(BOOTSTRAP_SAMPLES))
    return [round(means[int(0.025 * BOOTSTRAP_SAMPLES)], 4), round(means[math.ceil(0.975 * BOOTSTRAP_SAMPLES) - 1], 4)]


def compare(runs: list[dict[str, Any]], conditions: list[str]) -> dict[str, dict[str, Any]]:
    """Pair every other condition with baseline question by question.

    @param runs (list[dict[str, Any]]): the run records.
    @param conditions (list[str]): the conditions in report order.
    @return (dict[str, dict[str, Any]]): per condition: questions it scores better, worse, and tied on by mean score,
        and the accuracy difference from baseline with its bootstrap interval; empty without baseline.
    """
    if "baseline" not in conditions:
        return {}
    base_score, base_correct = _per_question(runs, "baseline", _score), _per_question(runs, "baseline", _correct)
    paired = {}
    for condition in conditions:
        if condition == "baseline":
            continue
        score, correct = _per_question(runs, condition, _score), _per_question(runs, condition, _correct)
        shared = [q for q in score if q in base_score]
        gaps = [score[q] - base_score[q] for q in shared]
        differences = [correct[q] - base_correct[q] for q in shared]
        paired[condition] = {
            "questions": len(shared),
            "better": sum(gap > 0 for gap in gaps),
            "worse": sum(gap < 0 for gap in gaps),
            "tied": sum(gap == 0 for gap in gaps),
            "accuracy_difference": round(statistics.fmean(differences), 4) if differences else None,
            "difference_ci": bootstrap(differences),
        }
    return paired


def summarize(runs: list[dict[str, Any]], conditions: list[str]) -> dict[str, dict[str, Any]]:
    """Total the runs of each condition.

    @param runs (list[dict[str, Any]]): the run records.
    @param conditions (list[str]): the conditions in report order.
    @return (dict[str, dict[str, Any]]): per condition: verdicts, accuracy with its bootstrap interval, accuracy per
        question kind, wall time, tokens, cost, and tool calls.
    """
    totals = {}
    for condition in conditions:
        mine = [r for r in runs if r["condition"] == condition]
        seconds = [r["seconds"] for r in mine]
        counts = {v: sum(r["verdict"] == v for r in mine) for v in (*VERDICTS, "unscored")}
        calls = [c for r in mine for c in r["tool_calls"]]
        judged = [r["judge_usage"] for r in mine if r["judge_usage"]["calls"]]
        totals[condition] = {
            "runs": len(mine),
            **counts,
            "accuracy": round(counts["correct"] / len(mine), 4) if mine else None,
            "accuracy_ci": bootstrap(list(_per_question(mine, condition, _correct).values())),
            "kinds": {
                kind: round(statistics.fmean(_correct(r) for r in mine if r["kind"] == kind), 4)
                for kind in dict.fromkeys(r["kind"] for r in mine)
            },
            "mean_seconds": round(statistics.fmean(seconds), 3) if seconds else None,
            "p95_seconds": sorted(seconds)[math.ceil(0.95 * len(seconds)) - 1] if seconds else None,
            "input_tokens": sum(r["usage"]["input_tokens"] for r in mine),
            "output_tokens": sum(r["usage"]["output_tokens"] for r in mine),
            **_cost([r["usage"] for r in mine]),
            "tool_calls": len(calls),
            "tool_errors": sum(not c["ok"] for c in calls),
            "failures": sum(r["failure"] is not None for r in mine),
            "judge_input_tokens": sum(u["input_tokens"] for u in judged),
            "judge_output_tokens": sum(u["output_tokens"] for u in judged),
            "judge_cost": _cost(judged)["cost"],
        }
    return totals


def _number(value: Any) -> str:
    if value is None:
        return "n/a"
    return f"{value:.2f}" if isinstance(value, float) else str(value)


def _interval(bounds: list[float] | None) -> str:
    """Render an interval as [low, high].

    @param bounds (list[float] | None): the bounds, or None.
    @return (str): the interval, or n/a.
    """
    return "n/a" if bounds is None else f"[{bounds[0]:.2f}, {bounds[1]:.2f}]"


def _kinds_markdown(summary: dict[str, dict[str, Any]]) -> list[str]:
    """Render accuracy per question kind, one column per condition.

    @param summary (dict[str, dict[str, Any]]): the totals per condition.
    @return (list[str]): the table lines.
    """
    kinds = list(dict.fromkeys(kind for s in summary.values() for kind in s["kinds"]))
    lines = ["| Kind | " + " | ".join(summary) + " |", "|---|" + "---|" * len(summary)]
    for kind in kinds:
        cells = [_number(s["kinds"].get(kind)) for s in summary.values()]
        lines.append(f"| {kind} | " + " | ".join(cells) + " |")
    return lines


def _paired_markdown(paired: dict[str, dict[str, Any]]) -> list[str]:
    """Render the paired comparison with baseline.

    @param paired (dict[str, dict[str, Any]]): the comparison per condition.
    @return (list[str]): the table lines, empty without a comparison.
    """
    if not paired:
        return []
    lines = ["| Versus baseline | Questions | Better | Worse | Tied | Accuracy difference | 95% CI |", "|---" * 7 + "|"]
    for condition, p in paired.items():
        lines.append(
            f"| {condition} | {p['questions']} | {p['better']} | {p['worse']} | {p['tied']} "
            f"| {_number(p['accuracy_difference'])} | {_interval(p['difference_ci'])} |"
        )
    return ["", *lines]


def markdown(result: dict[str, Any]) -> str:
    """Render the totals per condition as a markdown table, with lines for the judge and the graph build.

    @param result (dict[str, Any]): the benchmark result with runs and summary.
    @return (str): the markdown.
    """
    summary = result["summary"]
    lines = [
        "| Condition | Runs | Accuracy | 95% CI | Correct | Partial | Wrong | Unscored | Mean s | p95 s "
        "| Input tokens | Output tokens | Cost (USD) | Tool calls | Tool errors | Failures |",
        "|---" * 16 + "|",
    ]
    for condition, s in summary.items():
        cost = f"{s['cost']:.4f}" + ("" if s["cost_complete"] else " (partial)")
        lines.append(
            f"| {condition} | {s['runs']} | {_number(s['accuracy'])} | {_interval(s['accuracy_ci'])} | {s['correct']} "
            f"| {s['partial']} | {s['wrong']} "
            f"| {s['unscored']} | {_number(s['mean_seconds'])} | {_number(s['p95_seconds'])} | {s['input_tokens']} "
            f"| {s['output_tokens']} | {cost} | {s['tool_calls']} | {s['tool_errors']} | {s['failures']} |"
        )
    lines += ["", *_kinds_markdown(summary), *_paired_markdown(result.get("paired") or {})]
    judged = list(summary.values())
    lines += [
        "",
        f"Judge: {sum(s['judge_input_tokens'] for s in judged)} input tokens, "
        f"{sum(s['judge_output_tokens'] for s in judged)} output tokens, "
        f"{sum(s['judge_cost'] for s in judged):.4f} USD.",
    ]
    graph = result.get("graph")
    if graph:
        counts = graph.get("counts") or {}
        lines.append(
            f"Graph (gold): built in {graph['seconds']:.2f} s, {counts.get('entities')} entities, "
            f"{counts.get('relations')} current relations, {len(graph['tools'])} read-only tools."
        )
    extracted = result.get("extracted")
    if extracted:
        counts, f = extracted.get("counts") or {}, extracted["fidelity"]
        lines.append(
            f"Graph (extracted): built in {extracted['seconds']:.2f} s, {counts.get('entities')} entities, "
            f"{counts.get('relations')} current relations, {extracted['warnings']} warnings. Against the gold "
            f"graph: entity recall {_number(f['entity_recall'])}, relation precision "
            f"{_number(f['relation_precision'])}, relation recall {_number(f['relation_recall'])}."
        )
    return "\n".join(lines)


def _cell(text: Any) -> str:
    """Make text safe for one markdown table cell.

    @param text (Any): the text.
    @return (str): the text on one line with pipes escaped.
    """
    return " ".join(str(text or "").split()).replace("|", "\\|")


def audit_markdown(runs: list[dict[str, Any]], questions: list[dict[str, Any]], count: int) -> str:
    """Draw judged runs at random with a fixed seed for a person to grade beside the judge.

    @param runs (list[dict[str, Any]]): the run records.
    @param questions (list[dict[str, Any]]): the questions with their gold answers.
    @param count (int): how many runs to draw.
    @return (str): the markdown table, with an empty human verdict column.
    """
    by_id = {q["id"]: q for q in questions}
    judged = [r for r in runs if r["judge_usage"]["calls"]]
    drawn = random.Random(AUDIT_SEED).sample(judged, min(count, len(judged)))
    lines = [
        f"# Judge audit\n\n{len(drawn)} judged runs drawn at random. Fill in the human verdict "
        "(correct, partial, or wrong) by the rubric in scoring.py without looking at the judge column first.\n",
        "| Run | Question | Gold answer | Answer | Judge verdict | Judge reason | Human verdict |",
        "|---" * 7 + "|",
    ]
    for r in drawn:
        question = by_id[r["question_id"]]
        lines.append(
            f"| {r['condition']} {r['question_id']} #{r['attempt']} | {_cell(question['question'])} "
            f"| {_cell(question['answer'])} | {_cell(r['answer'])} | {r['verdict']} | {_cell(r['reason'])} | |"
        )
    return "\n".join(lines) + "\n"


def estimate_markdown(totals: dict[str, dict[str, Any]]) -> str:
    """Render the cost estimate as a markdown table.

    @param totals (dict[str, dict[str, Any]]): per condition and for the judge: input tokens, output tokens, and cost.
    @return (str): the markdown, with n/a where no price is known.
    """
    lines = ["| Estimate | Input tokens | Output tokens | Cost (USD) |", "|---|---|---|---|"]
    for name, total in totals.items():
        cost = "n/a" if total["cost"] is None else f"{total['cost']:.4f}"
        lines.append(f"| {name} | {total['input_tokens']} | {total['output_tokens']} | {cost} |")
    known = [t["cost"] for t in totals.values() if t["cost"] is not None]
    missing = "" if len(known) == len(totals) else " for the priced rows; pass --price or --judge-price for the rest"
    lines += ["", f"Estimated total: {sum(known):.4f} USD{missing}."]
    return "\n".join(lines)
