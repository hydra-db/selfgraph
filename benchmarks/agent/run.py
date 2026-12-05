from __future__ import annotations

import argparse
import asyncio
import importlib.util
import json
import sys
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from harness import CONDITIONS, GRAPHS, LiteLLMClient, Options, estimate, litellm_price, prepare, run_benchmark
from scoring import audit_markdown, compare, estimate_markdown, markdown, summarize

from selfgraph import __version__
from selfgraph.errors import SelfGraphError, surface_hint

RESULTS = Path(__file__).parent / "results"
INSTALL = 'pip install "selfgraph[llm,kuzu,mcp]"'
SELF_GRADING = (
    "warning: the judge is the agent model, and a model grading its own answers can bias the verdicts; "
    "pass --judge with a different model"
)


def _flag(parse: Any, expected: str) -> Any:
    """Wrap a parser so a bad flag value reports what was expected.

    @param parse (Callable[[str], Any]): parses the flag value and returns None when it is not valid.
    @param expected (str): what the flag expects, for the error.
    @return (Callable[[str], Any]): the argparse type function.
    """

    def checked(text: str) -> Any:
        try:
            value = parse(text)
        except ValueError:
            value = None
        if value is None:
            raise argparse.ArgumentTypeError(f"expected {expected}, got {text!r}")
        return value

    return checked


def _price(text: str) -> tuple[float, float] | None:
    """Parse INPUT,OUTPUT in USD per million tokens.

    @param text (str): the flag value, such as "0.5,1.5".
    @return (tuple[float, float] | None): the two prices, or None when one is negative.
    """
    input_price, output_price = (float(part) for part in text.split(","))
    return (input_price, output_price) if input_price >= 0 and output_price >= 0 else None


def _conditions(text: str) -> tuple[str, ...] | None:
    """Parse a comma-separated list of conditions.

    @param text (str): the flag value, such as "baseline,extracted".
    @return (tuple[str, ...] | None): the conditions without repeats, or None for an empty or unknown one.
    """
    names = tuple(dict.fromkeys(n.strip() for n in text.split(",") if n.strip()))
    return names if names and all(n in CONDITIONS for n in names) else None


def build_parser() -> argparse.ArgumentParser:
    """Build the benchmark's command line parser.

    @return (argparse.ArgumentParser): the parser.
    """
    price = _flag(_price, "INPUT,OUTPUT in USD per million tokens")
    parser = argparse.ArgumentParser(prog="run.py", description="Run one agent with and without SelfGraph tools.")
    parser.add_argument("--model", required=True, help="the agent model, in litellm form: provider/model")
    parser.add_argument("--judge", help="the judge model, in litellm form (default: --model)")
    parser.add_argument(
        "--conditions",
        type=_flag(_conditions, f"a comma-separated subset of {','.join(CONDITIONS)}"),
        default=CONDITIONS,
        help=",".join(CONDITIONS),
    )
    positive = _flag(lambda t: int(t) if int(t) > 0 else None, "N > 0")
    parser.add_argument("--questions", type=positive, help="first N")
    parser.add_argument("--repeats", type=positive, default=3, help="runs per question and condition (default 3)")
    parser.add_argument(
        "--distractors",
        type=_flag(lambda t: int(t) if int(t) >= 0 else None, "N >= 0"),
        default=200,
        help="distractor documents about other companies to add (default 200, 0 for the original corpus)",
    )
    parser.add_argument("--audit", type=positive, help="write N random judged runs to grade by hand")
    parser.add_argument("--price", type=price, help="INPUT,OUTPUT USD per million tokens for --model")
    parser.add_argument("--judge-price", type=price, help="INPUT,OUTPUT USD per million tokens for --judge")
    parser.add_argument("--extract-model", help="the model SelfGraph extracts the graph with (default: --model)")
    parser.add_argument("--extract-price", type=price, help="INPUT,OUTPUT USD per million tokens for extraction")
    parser.add_argument("--estimate", action="store_true", help="print the cost estimate and stop")
    parser.add_argument("--results", type=Path, default=RESULTS, help="folder for the results JSON")
    return parser


def check_requirements(options: Options, calls_litellm: bool) -> str | None:
    """Find a missing package or API key before any model call.

    @param options (Options): the run options.
    @param calls_litellm (bool): whether the run calls models through litellm.
    @return (str | None): what is missing, or None when the run can start.
    """
    extracts = "extracted" in options.conditions
    needed = (["litellm"] if calls_litellm else []) + (["instructor"] if calls_litellm and extracts else [])
    needed += ["kuzu", "mcp"] if set(GRAPHS) & set(options.conditions) else []
    missing = [name for name in needed if importlib.util.find_spec(name) is None]
    if missing:
        return f"the benchmark needs {', '.join(missing)}; {INSTALL}"
    models = (options.model, options.judge, *([options.extract_model] if extracts else []))
    for model in dict.fromkeys(models) if calls_litellm else ():
        import litellm

        found = litellm.validate_environment(model=model)
        if not found.get("keys_in_environment"):
            return f"no API key for {model}: set {' or '.join(found.get('missing_keys') or ['its API key'])}"
    return None


def main(argv: list[str] | None = None, client: Any = None) -> int:
    """Print the cost estimate, run the benchmark, write results/<timestamp>.json (and the audit), and print totals.

    @param argv (list[str] | None): the arguments, or None for sys.argv.
    @param client (Any): the model client, or None for litellm.
    @return (int): the exit code.
    """
    args = build_parser().parse_args(argv)
    judge = args.judge or args.model
    price = args.price or litellm_price(args.model)
    judge_price = args.judge_price or (price if judge == args.model else litellm_price(judge))
    extract = args.extract_model or args.model
    extract_price = args.extract_price or (price if extract == args.model else litellm_price(extract))
    options = Options(args.model, judge, args.conditions, args.questions, args.repeats, args.distractors, price)
    options = replace(options, judge_price=judge_price, extract_model=extract, extract_price=extract_price)
    problem = check_requirements(options, client is None and not args.estimate)
    if problem:
        print(f"error: {problem}", file=sys.stderr)
        return 2
    if judge == args.model:
        print(SELF_GRADING, file=sys.stderr)
    started = datetime.now(timezone.utc)
    try:
        setup = asyncio.run(prepare(options))
        print(estimate_markdown(estimate(setup, options)), flush=True)
        if args.estimate:
            return 0
        result = asyncio.run(run_benchmark(setup, options, client or LiteLLMClient()))
    except SelfGraphError as exc:
        print(f"error: {surface_hint(str(exc)).rstrip()}", file=sys.stderr)
        return 1
    result = {"started_at": started.isoformat(), "selfgraph": __version__, **result}
    result["summary"] = summarize(result["runs"], list(options.conditions))
    result["paired"] = compare(result["runs"], list(options.conditions))
    args.results.mkdir(parents=True, exist_ok=True)
    stamp = started.strftime("%Y%m%dT%H%M%SZ")
    path = args.results / f"{stamp}.json"
    path.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"\n{markdown(result)}\n\nresults: {path}")
    if args.audit:
        audit = args.results / f"{stamp}-audit.md"
        audit.write_text(audit_markdown(result["runs"], setup.questions, args.audit), encoding="utf-8")
        print(f"audit: {audit}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
