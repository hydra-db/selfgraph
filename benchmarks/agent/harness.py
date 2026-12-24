from __future__ import annotations

import asyncio
import json
import re
import tempfile
import time
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path
from typing import Any

import distractors
from scoring import JUDGE_PROMPT, fidelity, judge

from selfgraph.llm.base import _sends_temperature, summarize_error

DATA = Path(__file__).parent / "data"
CONDITIONS = ("baseline", "graph", "extracted")
GRAPHS = ("graph", "extracted")
STATEFUL_TOOLS = frozenset({"use_namespace"})
TODAY = "2025-09-01"
TOOL_OUTPUT_LIMIT = 12000
SEARCH_HIT_LIMIT = 40
LIST_LIMIT = 100
CHARS_PER_TOKEN = 4
ESTIMATE_STEPS = 5
ESTIMATE_OUTPUT = 60
EXTRACT_PASSES = 4
EXTRACT_PROMPT = 1000
EXTRACT_OUTPUT = 300
PAGE = 200
_DATE = re.compile(r"^Date:\s*(\d{4}-\d{2}-\d{2})\s*$", re.MULTILINE)

SYSTEM_PROMPT = (
    "You answer questions about Velloran, a software company, from its internal documents: meeting notes, "
    f"emails, wiki pages, and chat logs written between January and August 2025. Today is {TODAY}. Use the tools "
    "to find the answer and answer only from what they return. Facts change over time, so check dates. When two "
    "sources disagree, prefer the newer or more authoritative one and say so. If the documents do not hold the "
    "answer, say that you could not find it instead of guessing. End with a short, direct answer."
)
GROUP_PROMPT = (
    "The archive also holds documents of other companies in the same group, each named in its title. A question is "
    "about Velloran unless it names another company."
)
GRAPH_PROMPT = (
    "A knowledge graph built from the same documents is also available through the SelfGraph tools. Entity ids "
    "have the form type:name, such as person:jane-doe; find_entities and list_entities find them."
)

Price = tuple[float, float]


@dataclass
class Document:
    id: str
    title: str
    date: str
    text: str


@dataclass
class ToolCall:
    id: str
    name: str
    arguments: str


@dataclass
class Reply:
    content: str | None
    tool_calls: list[ToolCall]
    input_tokens: int = 0
    output_tokens: int = 0


def cost_of(input_tokens: float, output_tokens: float, price: Price | None) -> float | None:
    """Price some tokens.

    @param input_tokens (float): the input tokens.
    @param output_tokens (float): the output tokens.
    @param price (Price | None): USD per million input and output tokens, or None when unknown.
    @return (float | None): the cost in USD, or None without a price.
    """
    return None if price is None else (input_tokens * price[0] + output_tokens * price[1]) / 1_000_000


@dataclass
class Usage:
    input_tokens: int = 0
    output_tokens: int = 0
    cost: float | None = 0.0
    calls: int = 0

    def add(self, reply: Reply, price: Price | None) -> None:
        """Count one model call's tokens and cost; the cost becomes unknown without a price.

        @param reply (Reply): the model reply.
        @param price (Price | None): USD per million input and output tokens, or None when unknown.
        @return (None): nothing.
        """
        self.calls += 1
        self.input_tokens += reply.input_tokens
        self.output_tokens += reply.output_tokens
        cost = cost_of(reply.input_tokens, reply.output_tokens, price)
        self.cost = None if self.cost is None or cost is None else self.cost + cost


@dataclass
class Run:
    condition: str
    question_id: str
    kind: str
    attempt: int = 1
    answer: str = ""
    failure: str | None = None
    seconds: float = 0.0
    steps: int = 0
    usage: Usage = field(default_factory=Usage)
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    verdict: str | None = None
    reason: str | None = None
    judge_usage: Usage = field(default_factory=Usage)


@dataclass
class Options:
    model: str
    judge: str
    conditions: tuple[str, ...] = CONDITIONS
    questions: int | None = None
    repeats: int = 3
    distractors: int = 200
    price: Price | None = None
    judge_price: Price | None = None
    extract_model: str | None = None
    extract_price: Price | None = None
    concurrency: int = 4
    max_steps: int = 12
    timeout: float = 180.0


def litellm_price(model: str) -> Price | None:
    """Read a model's price from litellm's own cost data.

    @param model (str): the litellm model name.
    @return (Price | None): USD per million input and output tokens, or None when litellm has no price.
    """
    try:
        import litellm

        info = litellm.get_model_info(model)
        return (info["input_cost_per_token"] * 1_000_000, info["output_cost_per_token"] * 1_000_000)
    except Exception:  # noqa: BLE001
        return None


class LiteLLMClient:
    async def complete(self, model: str, messages: list[dict[str, Any]], tools: list[dict[str, Any]]) -> Reply:
        """Call a model through litellm and read its message and token usage.

        @param model (str): the litellm model name.
        @param messages (list[dict[str, Any]]): the conversation so far.
        @param tools (list[dict[str, Any]]): the tool specs, empty for none.
        @return (Reply): the reply.
        """
        import litellm

        litellm.suppress_debug_info = True
        kwargs: dict[str, Any] = {"drop_params": True, **({"tools": tools} if tools else {})}
        if _sends_temperature(model):
            kwargs["temperature"] = 0
        response = await litellm.acompletion(model=model, messages=messages, **kwargs)
        message, usage = response.choices[0].message, getattr(response, "usage", None)
        calls = [ToolCall(c.id, c.function.name, c.function.arguments or "{}") for c in (message.tool_calls or [])]
        tokens = (getattr(usage, "prompt_tokens", 0) or 0, getattr(usage, "completion_tokens", 0) or 0)
        return Reply(message.content, calls, *tokens)


def load_documents() -> list[Document]:
    """Read the benchmark documents, taking the title from the heading and the date from the Date line.

    @return (list[Document]): the documents in file name order.
    """
    return [document(path.stem, path.read_text(encoding="utf-8")) for path in sorted((DATA / "docs").glob("*.md"))]


def document(id: str, text: str) -> Document:
    """Read one document, taking the title from the heading and the date from the Date line.

    @param id (str): the document id.
    @param text (str): the full text.
    @return (Document): the document.
    """
    date = _DATE.search(text)
    return Document(id, text.splitlines()[0].lstrip("# "), date.group(1) if date else "", text)


def _spec(name: str, description: str, parameters: dict[str, Any]) -> dict[str, Any]:
    return {"type": "function", "function": {"name": name, "description": description, "parameters": parameters}}


class DocumentTools:
    def __init__(self, documents: list[Document]) -> None:
        self._documents = {d.id: d for d in documents}
        search = {"pattern": {"type": "string"}, "regex": {"type": "boolean", "default": False}}
        self.specs = [
            _spec(
                "list_documents",
                f"List the documents with their id, title, and date, up to {LIST_LIMIT} from offset (default 0), "
                "with the total count and the next page's offset, null on the last page.",
                {"type": "object", "properties": {"offset": {"type": "integer", "minimum": 0, "default": 0}}},
            ),
            _spec(
                "read_document",
                "Return the full text of one document.",
                {"type": "object", "properties": {"id": {"type": "string"}}, "required": ["id"]},
            ),
            _spec(
                "search_documents",
                "Find lines that contain a pattern, ignoring case, across all documents. With regex true the "
                f"pattern is a regular expression, else plain text. Returns up to {SEARCH_HIT_LIMIT} lines.",
                {"type": "object", "properties": search, "required": ["pattern"]},
            ),
        ]

    async def call(self, name: str, arguments: dict[str, Any]) -> str:
        """Run one document tool.

        @param name (str): the tool name.
        @param arguments (dict[str, Any]): the parsed arguments.
        @return (str): the tool output; raises ValueError for a bad argument.
        """
        if name == "list_documents":
            offset = arguments.get("offset", 0)
            if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
                raise ValueError("offset must be a non-negative integer")
            total = len(self._documents)
            listed = list(self._documents.values())[offset : offset + LIST_LIMIT]
            following = offset + LIST_LIMIT
            return json.dumps(
                {
                    "documents": [{"id": d.id, "title": d.title, "date": d.date} for d in listed],
                    "total": total,
                    "next_offset": following if following < total else None,
                }
            )
        if name == "read_document":
            document = self._documents.get(arguments.get("id", ""))
            if document is None:
                raise ValueError(f"no document with id {arguments.get('id')!r}; list_documents gives the ids")
            return document.text
        pattern = arguments.get("pattern")
        if not isinstance(pattern, str) or not pattern:
            raise ValueError("pattern must be a non-empty string")
        try:
            matcher = re.compile(pattern if arguments.get("regex") else re.escape(pattern), re.IGNORECASE)
        except re.error as exc:
            raise ValueError(f"invalid regular expression: {exc}") from exc
        hits = [
            {"id": d.id, "line": number, "text": line}
            for d in self._documents.values()
            for number, line in enumerate(d.text.splitlines(), 1)
            if matcher.search(line)
        ]
        return json.dumps({"hits": hits[:SEARCH_HIT_LIMIT], "total": len(hits)})


class GraphTools:
    def __init__(self, server: Any, tools: list[Any]) -> None:
        self._server = server
        self.names = [t.name for t in tools]
        self.specs = [_spec(t.name, t.description or "", t.input_schema) for t in tools]

    @classmethod
    async def open(cls) -> GraphTools:
        """Build the MCP server in process with every tool and keep the read-only ones, except ones that change state.

        @return (GraphTools): the graph tools, with the server's own descriptions and schemas.
        """
        from selfgraph.mcp import server as srv

        srv._state.settings = replace(srv._state.settings or srv.settings_from_env(), tools="all")
        server = srv.build_server()
        tools = await server.list_tools()
        return cls(
            server,
            [t for t in tools if t.annotations and t.annotations.read_only_hint and t.name not in STATEFUL_TOOLS],
        )

    async def call(self, name: str, arguments: dict[str, Any]) -> str:
        """Call one tool through the MCP server, so arguments are checked and errors reported as a client sees them.

        @param name (str): the tool name.
        @param arguments (dict[str, Any]): the parsed arguments.
        @return (str): the text content of the result; raises ValueError with the server's error result.
        """
        result = await self._server.call_tool(name, arguments)
        text = "\n".join(c.text for c in result.content if getattr(c, "text", None) is not None)
        if result.is_error:
            raise ValueError(text)
        return text


class Toolbox:
    def __init__(self, *groups: DocumentTools | GraphTools) -> None:
        self.specs = [spec for group in groups for spec in group.specs]
        self._owners = {spec["function"]["name"]: group for group in groups for spec in group.specs}

    async def call(self, call: ToolCall, run: Run) -> str:
        """Run one tool call, record it on the run, and return the text the model sees, errors included.

        @param call (ToolCall): the call the model made.
        @param run (Run): the run to record the call on.
        @return (str): the tool output cut at TOOL_OUTPUT_LIMIT characters, or an error line.
        """
        started = time.perf_counter()
        record: dict[str, Any] = {"name": call.name, "arguments": call.arguments, "ok": False}
        run.tool_calls.append(record)
        try:
            owner = self._owners.get(call.name)
            arguments = json.loads(call.arguments or "{}")
            if owner is None or not isinstance(arguments, dict):
                raise ValueError(f"unknown tool {call.name!r}" if owner is None else "arguments must be an object")
            output = await owner.call(call.name, arguments)
            record["ok"] = True
        except Exception as exc:  # noqa: BLE001
            record["error"] = str(exc)
            output = f"Error: {exc}"
        record["seconds"] = round(time.perf_counter() - started, 4)
        cut = f"\n[cut at {TOOL_OUTPUT_LIMIT} of {len(output)} characters]" if len(output) > TOOL_OUTPUT_LIMIT else ""
        return output[:TOOL_OUTPUT_LIMIT] + cut


@dataclass
class Setup:
    documents: list[Document]
    questions: list[dict[str, Any]]
    facts: dict[str, Any]
    toolboxes: dict[str, Toolbox]
    prompts: dict[str, str]
    tools: list[str] | None


async def prepare(options: Options) -> Setup:
    """Load the dataset and build each condition's tools and prompt, without opening a graph or calling a model.

    @param options (Options): the run options.
    @return (Setup): the documents, questions, gold facts, toolboxes, prompts, and graph tool names.
    """
    from selfgraph.mcp import server as srv

    documents = load_documents()
    questions = json.loads((DATA / "questions.json").read_text(encoding="utf-8"))[: options.questions]
    facts = json.loads((DATA / "facts.json").read_text(encoding="utf-8"))
    reserved = {name for e in facts["entities"] for name in [e["name"], *e.get("aliases", [])]}
    extra, extra_facts = distractors.generate(options.distractors, reserved)
    documents += [document(id, text) for id, text in extra]
    facts = {**facts, **{key: facts[key] + extra_facts[key] for key in ("entities", "relations")}}
    system = f"{SYSTEM_PROMPT} {GROUP_PROMPT}" if extra else SYSTEM_PROMPT
    toolboxes = {"baseline": Toolbox(DocumentTools(documents))}
    prompts = {"baseline": system}
    graph = await GraphTools.open() if set(GRAPHS) & set(options.conditions) else None
    for condition in GRAPHS if graph is not None else ():
        toolboxes[condition] = Toolbox(DocumentTools(documents), graph)
        prompts[condition] = f"{system} {GRAPH_PROMPT}\n\n{srv.INSTRUCTIONS}"
    return Setup(documents, questions, facts, toolboxes, prompts, graph.names if graph else None)


def estimate(setup: Setup, options: Options) -> dict[str, dict[str, Any]]:
    """Estimate a run's tokens and cost from the size of the prompts, tool specs, documents, and questions.

    @param setup (Setup): the prepared run.
    @param options (Options): the run options, for the conditions and prices.
    @return (dict[str, dict[str, Any]]): per condition, for the judge, and for extraction when the extracted
        condition runs: input tokens, output tokens, and cost.
    """
    count, steps, out = len(setup.questions) * options.repeats, ESTIMATE_STEPS, ESTIMATE_OUTPUT
    asked = sum(len(q["question"]) for q in setup.questions) / CHARS_PER_TOKEN
    gold = sum(len(q["answer"]) for q in setup.questions) / CHARS_PER_TOKEN
    document = sum(len(d.text) for d in setup.documents) / max(1, len(setup.documents)) / CHARS_PER_TOKEN
    totals = {}
    for condition in options.conditions:
        fixed = len(setup.prompts[condition] + json.dumps(setup.toolboxes[condition].specs)) / CHARS_PER_TOKEN
        grown = steps * (steps - 1) / 2 * (document + out)
        totals[condition] = (
            count * (steps * fixed + grown) + options.repeats * steps * asked,
            count * steps * out,
            options.price,
        )
    runs = len(options.conditions)
    judged = runs * (count * (len(JUDGE_PROMPT) / CHARS_PER_TOKEN + out) + options.repeats * (asked + gold))
    totals["judge"] = (judged, runs * count * out, options.judge_price)
    if "extracted" in options.conditions:
        calls = len(setup.documents) * EXTRACT_PASSES
        text = sum(len(d.text) for d in setup.documents) / CHARS_PER_TOKEN
        totals["extract"] = (
            calls * EXTRACT_PROMPT + EXTRACT_PASSES * text,
            calls * EXTRACT_OUTPUT,
            options.extract_price,
        )
    return {
        name: {"input_tokens": round(i), "output_tokens": round(o), "cost": cost_of(round(i), round(o), price)}
        for name, (i, o, price) in totals.items()
    }


async def ask(client: Any, options: Options, question: str, system: str, toolbox: Toolbox, run: Run) -> None:
    """Run the tool loop on one question until the model answers or the step limit is hit, recording on the run.

    @param client (Any): the model client, with an async complete(model, messages, tools).
    @param options (Options): the run options, for the model, its price, and the step limit.
    @param question (str): the question.
    @param system (str): the system prompt.
    @param toolbox (Toolbox): the tools the model may call.
    @param run (Run): the run to record the answer, usage, and tool calls on.
    @return (None): nothing.
    """
    messages: list[dict[str, Any]] = [{"role": "system", "content": system}, {"role": "user", "content": question}]
    for _ in range(options.max_steps):
        reply = await client.complete(options.model, messages, toolbox.specs)
        run.steps += 1
        run.usage.add(reply, options.price)
        if not reply.tool_calls:
            run.answer = (reply.content or "").strip()
            return
        calls = [
            {"id": c.id, "type": "function", "function": {"name": c.name, "arguments": c.arguments}}
            for c in reply.tool_calls
        ]
        messages.append({"role": "assistant", "content": reply.content, "tool_calls": calls})
        for call in reply.tool_calls:
            messages.append({"role": "tool", "tool_call_id": call.id, "content": await toolbox.call(call, run)})
    run.failure = "step_limit"


async def _configure(folder: Path, llm_model: str | None = None) -> None:
    """Point the MCP server at a fresh embedded Kuzu graph with the benchmark schema and supersede contradictions.

    @param folder (Path): an empty folder for the graph files.
    @param llm_model (str | None): the extraction model in provider/model form, or None for no LLM.
    @return (None): nothing.
    """
    from selfgraph.mcp import server as srv
    from selfgraph.runtime import GraphSettings

    schema = json.loads((DATA / "schema.json").read_text(encoding="utf-8"))
    uri = str(folder / "graph.kuzu")
    await srv.configure(
        GraphSettings(store="kuzu", uri=uri, schema=schema, contradiction="supersede", llm_model=llm_model)
    )


async def build_graph(folder: Path, facts: dict[str, Any]) -> dict[str, Any]:
    """Configure the MCP server on a fresh graph and fill it from the gold facts.

    @param folder (Path): an empty folder for the graph files.
    @param facts (dict[str, Any]): the gold facts, as insert_facts input.
    @return (dict[str, Any]): what was built: entity and relation counts, warnings, and seconds taken.
    """
    from selfgraph.mcp import server as srv

    await _configure(folder)
    started = time.perf_counter()
    result = await srv.insert_facts(facts)
    counts = (await srv.check_readiness()).get("counts")
    seconds = round(time.perf_counter() - started, 3)
    return {"seconds": seconds, "counts": counts, "warnings": len(result.get("warnings") or [])}


async def _every(tool: Any, **arguments: Any) -> list[dict[str, Any]]:
    """Read every page of a paged MCP tool.

    @param tool (Callable[..., Awaitable[dict[str, Any]]]): the tool, such as list_entities.
    @param arguments (Any): the tool's filter arguments.
    @return (list[dict[str, Any]]): the items of every page.
    """
    items, cursor = [], None
    while True:
        page = await tool(limit=PAGE, cursor=cursor, **arguments)
        items += page["items"]
        cursor = page.get("next_cursor")
        if not cursor:
            return items


async def build_extracted(folder: Path, setup: Setup, options: Options) -> dict[str, Any]:
    """Configure the MCP server on a fresh graph and let SelfGraph extract it from the documents, oldest first.

    @param folder (Path): an empty folder for the graph files.
    @param setup (Setup): the prepared run, for the documents and the gold facts.
    @param options (Options): the run options, for the extraction model.
    @return (dict[str, Any]): what was built: counts, warnings, seconds, and fidelity against the gold facts.
    """
    from selfgraph.mcp import server as srv

    await _configure(folder, options.extract_model or options.model)
    started, warnings = time.perf_counter(), 0
    for document in sorted(setup.documents, key=lambda d: (d.date, d.id)):
        result = await srv.upsert_text(document.text, source_id=document.id, event_time=document.date or None)
        warnings += len(result.get("warnings") or [])
    seconds = round(time.perf_counter() - started, 3)
    counts = (await srv.check_readiness()).get("counts")
    entities = await _every(srv.list_entities)
    relations = await _every(srv.list_relations, include_invalidated=True)
    return {
        "seconds": seconds,
        "counts": counts,
        "warnings": warnings,
        "fidelity": fidelity(setup.facts, entities, relations),
    }


async def _attempt(
    client: Any, options: Options, setup: Setup, question: dict[str, Any], condition: str, attempt: int
) -> Run:
    """Answer and score one question under one condition.

    @param client (Any): the model client.
    @param options (Options): the run options.
    @param setup (Setup): the prepared run, for the condition's tools and prompt.
    @param question (dict[str, Any]): the question with its gold answer.
    @param condition (str): "baseline" or "graph".
    @param attempt (int): which repeat of the question this is, from 1.
    @return (Run): the scored run; a run with no answer is wrong, a judge failure unscored.
    """
    run = Run(condition, question["id"], question["kind"], attempt)
    started = time.perf_counter()
    try:
        asked = ask(client, options, question["question"], setup.prompts[condition], setup.toolboxes[condition], run)
        await asyncio.wait_for(asked, options.timeout)
    except asyncio.TimeoutError:
        run.failure = "timeout"
    except Exception as exc:  # noqa: BLE001
        run.failure = summarize_error(exc)
    run.seconds = round(time.perf_counter() - started, 3)
    if run.failure is not None or not run.answer:
        run.verdict, run.reason = "wrong", f"no answer ({run.failure or 'empty'})"
        return run
    try:
        verdict = await asyncio.wait_for(judge(client, options.judge, question, run.answer), options.timeout)
        run.verdict, run.reason = verdict["verdict"], verdict["reason"]
        run.judge_usage.add(verdict["reply"], options.judge_price)
    except Exception as exc:  # noqa: BLE001
        run.verdict, run.reason = "unscored", summarize_error(exc)
    return run


async def run_benchmark(setup: Setup, options: Options, client: Any) -> dict[str, Any]:
    """Run each question options.repeats times per condition, extracting first so a failure wastes no agent call.

    @param setup (Setup): the prepared run.
    @param options (Options): the run options.
    @param client (Any): the model client for the agent and the judge.
    @return (dict[str, Any]): the options, the gold and extracted graph builds, and one record per run.
    """
    from selfgraph.mcp import server as srv

    gate = asyncio.Semaphore(options.concurrency)
    attempts = range(1, options.repeats + 1)
    builds: dict[str, Any] = {"graph": None, "extracted": None}
    runs: dict[str, list[Run]] = {}

    async def gated(question: dict[str, Any], condition: str, attempt: int) -> Run:
        async with gate:
            return await _attempt(client, options, setup, question, condition, attempt)

    for condition in sorted(options.conditions, key=lambda c: c != "extracted"):
        with tempfile.TemporaryDirectory(prefix="selfgraph-agent-bench-") as folder:
            try:
                if condition == "graph":
                    builds[condition] = {**await build_graph(Path(folder), setup.facts), "tools": setup.tools}
                elif condition == "extracted":
                    builds[condition] = {**await build_extracted(Path(folder), setup, options), "tools": setup.tools}
                runs[condition] = await asyncio.gather(
                    *(gated(q, condition, a) for q in setup.questions for a in attempts)
                )
            finally:
                await srv.close()
    runs_json = [asdict(r) for condition in options.conditions for r in runs[condition]]
    return {"options": asdict(options), "documents": len(setup.documents), **builds, "runs": runs_json}
