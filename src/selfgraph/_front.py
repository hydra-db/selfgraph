from __future__ import annotations

import argparse
import contextlib
import difflib
import logging
import re
import sys
from collections.abc import Collection, Iterator, Sequence
from datetime import datetime, timezone
from typing import Any

from ._answer import COOL, HOT, Answer, Fail, cmd, dump, one_line, person, prune, tokens
from ._look import cells, count
from ._ops import parse_time
from ._shell import ask
from .client import SelfGraph
from .errors import NotFoundError, SelfGraphError
from .models import Page, Relation, RelationConflict
from .retrieval import _conflicts
from .runtime import SETTING_KEYS, to_jsonable
from .schema import contradiction_caps

FRONT = {
    "status": ("read", "selfgraph"),
    "retrieve": ("read", "selfgraph retrieve 'who manages Pellucid Marine'"),
    "show": ("read", "selfgraph show 'Ruth Abernethy'"),
    "add": ("write", "selfgraph add 'Ruth Abernethy' MANAGES_ACCOUNT 'Pellucid Marine' --source handover.md"),
    "conflicts": ("read", "selfgraph conflicts"),
    "settle": ("destructive", "selfgraph settle relation:38fc6fd61836894edacbd846 --dry-run"),
}
OWN = frozenset({"status", "show", "add", "conflicts", "settle", "help"})
SHORT = {
    "retrieve": "the facts that answer a question, with sources",
}
GROUPS = {
    "Connect": "install analyze mcp studio tui init doctor llm namespaces migrate completion version",
    "Write in bulk": "upsert sync code import",
    "Read": "search neighbors path diff view query export readiness check-answerable check-citations",
    "Objects": "entity relation source decision preference schema",
    "Repair": "maintenance drop-namespace",
}
SHARED = [
    ("--json, --text", "force one format (JSON when piped, text on a terminal)"),
    ("--fields A,B", "return only these fields of each row, as JSON"),
    ("--namespace NAME", "which graph (default $SELFGRAPH_NAMESPACE, else default)"),
]
ASKS = frozenset(
    {
        "source retire",
        "relation delete",
        "relation delete-many",
        "relation end",
        "entity delete",
        "entity delete-many",
        "entity merge",
        "decision delete",
        "preference delete",
    }
)
CONFIRMS = frozenset({"drop-namespace", "source erase"})
_ALIASES = frozenset({"insert"})
_READS = frozenset(
    ("get", "list", "find", "versions", "evidence", "merges", "export", "codegen")
    + ("from-tables", "suggest", "impact", "unused", "endpoints", "hook status", "check", "duplicate-entities")
)
_READ_TOP = frozenset(f"{GROUPS['Read']} namespaces version doctor completion status show conflicts help".split()) - {
    "query"
}
_SERVERS = frozenset({"mcp", "studio", "tui"})
_FULL = ("entity", "strategy", "seeds", "rerank", "k", "max_nodes", "known_at", "valid_from", "valid_to") + (
    *("at_commit", "skip_hubs", "context_only", "numbered", "full", "diversity", "max_passages", "type"),
    *("relation_type", "source_id", "number_passages_only", "explain"),
)
_MOST_DATED = 20_000


def _paged(p: argparse.ArgumentParser, limit: int, budget: int) -> None:
    """Add the flags that cap how many rows a command prints and what they cost.

    @param p (argparse.ArgumentParser): the command's parser.
    @param limit (int): the default number of rows.
    @param budget (int): the default number of tokens.
    @return (None): nothing.
    """
    p.add_argument("--limit", type=int, default=limit, metavar="N", help=f"most rows to return (default {limit})")
    p.add_argument(
        "--budget-tokens",
        type=int,
        default=budget,
        metavar="N",
        help=f"stop before the answer costs more than this (default {budget})",
    )


def add_dry_run(p: argparse.ArgumentParser) -> None:
    p.add_argument("--dry-run", action="store_true", help="print what would change and write nothing")


def add_yes(p: argparse.ArgumentParser) -> None:
    p.add_argument("--yes", action="store_true", help="go ahead without asking")


def add_commands(sub: Any, when: Any) -> None:
    """Add the commands an agent needs most, which all answer in the same form.

    @param sub (Any): the top-level subparsers.
    @param when (Any): the argparse type of a date.
    @return (None): nothing.
    """
    st = sub.add_parser("status", help="what is in the graph and what needs attention; the default command")
    st.set_defaults(func=_status)
    sh = sub.add_parser("show", help="everything known about one person, system or customer")
    sh.add_argument("entity", metavar="ENTITY", help="a name or an id")
    sh.add_argument("--history", action="store_true", help="include facts that are no longer true")
    _paged(sh, 30, 1200)
    sh.set_defaults(func=_show)
    ad = sub.add_parser("add", help="state one fact and where it came from")
    ad.add_argument("subject", metavar="FROM", help="a name or an id")
    ad.add_argument("type", metavar="TYPE", help="a fact type from the schema")
    ad.add_argument("object", metavar="TO", help="a name or an id")
    ad.add_argument("--source", required=True, metavar="ID", help="where this came from: a file, a thread, a ticket")
    ad.add_argument("--quote", metavar="TEXT", help="the words in the source that say so")
    ad.add_argument("--since", type=when, metavar="DATE", help="when it became true")
    ad.add_argument("--supersede", action="store_true", help="retire the older fact this one replaces")
    ad.add_argument("--new-type", action="store_true", help="allow a fact type the schema does not have")
    add_dry_run(ad)
    ad.set_defaults(func=_add)
    co = sub.add_parser("conflicts", help="facts that cannot all be true now")
    co.add_argument("--about", metavar="ENTITY", help="only conflicts on this name or id")
    _paged(co, 10, 1200)
    co.set_defaults(func=_list_conflicts)
    se = sub.add_parser("settle", help="keep the true claim and retire the others")
    se.add_argument("keep", nargs="+", metavar="CLAIM", help="id of the claim that is true, from conflicts")
    se.add_argument("--source", metavar="ID", help="what proves it")
    se.add_argument("--quote", metavar="TEXT", help="the words in the source that say so")
    se.add_argument(
        "--delete-newer", action="store_true", help="also delete a rival claim that starts on or after the kept one"
    )
    add_dry_run(se)
    add_yes(se)
    se.set_defaults(func=_settle)
    he = sub.add_parser("help", help="the commands, or the arguments of one")
    he.add_argument("words", nargs="*", metavar="COMMAND", help="a command, a group of them, or settings")
    he.add_argument("--all", action="store_true", help="list every command")
    he.set_defaults(func=None)


def is_short(args: argparse.Namespace, wanted: bool) -> bool:
    """Whether a retrieve answers with ranked facts instead of the whole result.

    @param args (argparse.Namespace): the parsed command.
    @param wanted (bool): the short answer is what this caller gets by default.
    @return (bool): True when it does; a flag that only the whole result has always gives the whole result.
    """
    if args.command != "retrieve" or not args.query or any(_given(args, *_FULL)):
        return False
    return args.context_format == "prompt" and (wanted or args.limit is not None)


def _day(value: datetime | None) -> str | None:
    return None if value is None else value.astimezone(timezone.utc).date().isoformat()


def _begins(r: Relation) -> datetime:
    """When a fact became true: its date, or when it was saved without one."""
    from .tui.data import begins

    return begins(r)


async def _pages(listing: Any, **where: Any) -> list[Any]:
    """Read every page of a list.

    @param listing (Any): the list method.
    @param where (Any): its filters.
    @return (list[Any]): every item.
    """
    rows: list[Any] = []
    cursor = None
    while True:
        page: Page[Any] = await listing(limit=200, cursor=cursor, **where)
        rows += page.items
        cursor = page.next_cursor
        if not cursor:
            return rows


class _Reader:
    def __init__(self, graph: SelfGraph) -> None:
        """Read one graph for one command, with the names of entities cached for reading aloud.

        @param graph (SelfGraph): the open graph.
        """
        self.g = graph
        self.names: dict[str, str] = {}

    async def name(self, id: str) -> str:
        """The name of an entity on one line, or its id when it is gone."""
        from .tui.data import clean

        if id not in self.names:
            found = await self.g.entities.get(id)
            self.names[id] = clean(found.name) if found else id
        return self.names[id]

    async def sentence(self, r: Relation) -> str:
        return f"{await self.name(r.from_entity)} {r.type} {await self.name(r.to_entity)}"

    async def row(self, r: Relation, conflicted: Collection[str] = ()) -> dict[str, Any]:
        """A fact in as few tokens as still let an agent cite it and act on it.

        @param r (Relation): the fact.
        @param conflicted (Collection[str]): the ids of facts in an open conflict.
        @return (dict[str, Any]): its id, sentence, dates, source, and marks.
        """
        page = await self.g.relations.evidence(r.id, limit=3) if r.source_count else None
        out = {
            "id": r.id,
            "fact": await self.sentence(r),
            "since": _day(r.event_time),
            "source": next((e.source_id for e in page.items if e.source_id), None) if page else None,
            "until": _day(r.invalidated_at),
            "certified_by": r.certified_by,
            "conflict": r.id in conflicted or None,
        }
        return {k: v for k, v in out.items() if v is not None}

    async def conflicts(
        self, relations: Sequence[Relation] | None = None, at: datetime | None = None
    ) -> list[RelationConflict]:
        """Find what cannot all be true among some facts, or in the whole graph.

        @param relations (Sequence[Relation] | None): the facts to check, or None for every fact with a limit.
        @param at (datetime | None): a time to check them at, or None for now.
        @return (list[RelationConflict]): the conflicts.
        """
        if relations is None:
            await self.g._reader()
            types = sorted({name for cap in contradiction_caps(self.g.schema).values() for name in cap.types})
            relations = [r for type in types for r in await _pages(self.g.relations.list, type=type)]
        return await _conflicts(self.g, self.g.namespace, relations, await self.g._read_at(at))

    def limits(self, type: str) -> dict[str, int]:
        """How many facts of a type the schema allows at once.

        @param type (str): the fact type.
        @return (dict[str, int]): the limit by side, from or to, for each side that has one.
        """
        cap = contradiction_caps(self.g.schema).get(type)
        return dict(cap.limits) if cap else {}

    async def entity(self, text: str, field: str) -> Any:
        """The entity a name or an id means. It never guesses: two matches or none is a failure that lists them.

        @param text (str): the name or id.
        @param field (str): the argument it came from.
        @return (Entity): the entity.
        """
        found = await self.g.entities.get(text) if ":" in text else None
        exact = [found] if found else [m.entity for m in await self.g.entities.find(text, limit=5)]
        if len(exact) == 1:
            return exact[0]
        near = exact or await self._like(text.split(":", 1)[-1])
        choices = [{"id": e.id, "name": e.name} for e in near]
        if exact:
            raise Fail(
                "invalid_argument",
                f"{text!r} matches {len(exact)} entities; name one by its id",
                field=field,
                choices=choices,
            )
        raise Fail(
            "not_found",
            f"nothing here is called {text!r}",
            field=field,
            choices=choices or None,
            exit=1,
            fix=cmd("show", near[0].id) if near else cmd("search", text),
        )

    async def _like(self, text: str) -> list[Any]:
        """Find up to five entities whose name shares a word with a text, or is spelt close to it."""
        words, found, cursor = set(text.lower().split()), [], None
        for _ in range(10):
            page = await self.g.entities.list(limit=200, cursor=cursor)
            found += [e for e in page.items if words & set(" ".join([e.name, *e.aliases]).lower().split())]
            cursor = page.next_cursor
            if not cursor or len(found) >= 5:
                break
        return found[:5] or [m.entity for m in await self.g.entities.find(text, fuzzy=True, limit=5)]


def _table(rows: Sequence[dict[str, Any]]) -> str:
    """Line facts up with their dates and sources, one to a line."""
    wide = max((cells(r["fact"]) for r in rows), default=0)
    lines = []
    for r in rows:
        when = r.get("since", "") + (f" to {r['until']}" if r.get("until") else "")
        fact = r["fact"] + " " * (wide - cells(r["fact"]))
        fact = f"{HOT}{fact}{COOL}" if r.get("conflict") else fact
        lines.append(f"  {fact}  {when:<10}  {r.get('source', '')}".rstrip())
    return "\n".join(lines)


def _cut(rows: Sequence[Any], args: argparse.Namespace) -> list[Any]:
    """Keep the first rows that fit the limit and the token budget, and always one.

    @param rows (Sequence[Any]): the rows, best first.
    @param args (argparse.Namespace): the parsed command, with limit and budget_tokens.
    @return (list[Any]): the rows to print.
    """
    spent, kept = 0, []
    for row in rows[: args.limit]:
        spent += tokens(row)
        if kept and spent > args.budget_tokens:
            break
        kept.append(row)
    return kept


def check(args: argparse.Namespace) -> None:
    """Refuse a limit or a budget below one, and a quote that names no source.

    @param args (argparse.Namespace): the parsed command.
    @return (None): nothing; raises Fail.
    """
    for key in ("limit", "budget_tokens"):
        if (value := getattr(args, key, None)) is not None and value < 1:
            flag = f"--{key.replace('_', '-')}"
            raise Fail("invalid_argument", f"{flag} must be at least 1", field=key, fix=cmd("help", args.command))
    if getattr(args, "quote", None) and not args.source:
        raise Fail("invalid_argument", "--quote needs --source", field="source", fix=cmd("help", args.command))


async def _status(graph: SelfGraph, args: argparse.Namespace) -> Answer:
    """Say what the graph holds and what needs attention, with the history of its facts.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed command.
    @return (Answer): the counts and what to run next.
    """
    ready = await graph.readiness()
    if not ready.reachable and "start_local is off" in (ready.error or ""):
        said = "no graph is running for this project yet; init starts one"
        raise Fail("store_unreachable", said, exit=1, fix=cmd("init"))
    if not ready.reachable:
        raise Fail(
            "store_unreachable",
            f"cannot open the graph: {ready.error}",
            retryable=True,
            exit=1,
            fix=cmd("help", "settings"),
        )
    held = {k: v for k, v in (ready.counts or {}).items() if isinstance(v, int)}
    small = held.get("relations", 0) <= _MOST_DATED
    rows = await _pages(graph.relations.list) if small else None
    clashes = await _Reader(graph).conflicts(rows)
    facts = held.get("relations", 0) if rows is None else len(rows)
    data = {
        "store": ready.store,
        "namespace": ready.namespace,
        "entities": held.get("entities", 0),
        "facts": facts,
        "decisions": held.get("decisions", 0),
        "conflicts": len(clashes),
    }
    if not data["entities"]:
        following = [
            ("connect an agent", cmd("install", "claude")),
            ("add facts from a file", cmd("upsert", "facts", "facts.json")),
        ]
        return Answer(data, "This graph is empty.", following)
    text = f"  {count(data['entities'], 'entity')}, {count(data['decisions'], 'decision')}"
    following = [("ask the graph", cmd("retrieve", "QUESTION"))]
    if clashes:
        text += f"\n  {HOT}{count(len(clashes), 'conflict')} open{COOL}"
        following.insert(0, ("see what disagrees", cmd("conflicts")))
    dated = {r.id: r.event_time for r in rows or () if r.event_time}
    began = [max(at) for c in clashes if (at := [dated[i] for i in c.relations if i in dated])]
    return Answer(data, text, following, history=(list(dated.values()), began, facts))


async def answer(graph: SelfGraph, args: argparse.Namespace) -> Answer:
    """Answer a question with ranked facts, each with its date and source.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed retrieve command.
    @return (Answer): the facts that fit the limit and the budget.
    """
    args.limit, args.budget_tokens = args.limit or 12, args.budget_tokens or 800
    question = " ".join(args.query)
    found = await graph.retrieve(question, depth=1 if args.depth is None else args.depth, as_of=args.as_of)
    held = {r.id: r for r in found.subgraph.relations}
    ranked = [held[c.id] for c in found.context_records if c.id in held]
    data: dict[str, Any] = {"question": question, "about": [s.entity.id for s in found.seeds if s.entity][:3]}
    if not ranked:
        look = ("look for the name", cmd("search", question.lstrip("- ")))
        return Answer({**data, "facts": []}, "The graph has nothing on that.", [look])
    clashing = {i for c in found.conflicts for i in c.relations}
    reader = _Reader(graph)
    kept = data["facts"] = _cut([await reader.row(r, clashing) for r in ranked[: args.limit]], args)
    shown = {r["id"] for r in kept}
    clash = next((c for c in found.conflicts if shown & set(c.relations)), None)
    following = [("these facts disagree", cmd("conflicts", "--about", clash.endpoint))] if clash else []
    again = ["retrieve", question.lstrip("- "), *_given(args, "depth", "as_of")]
    more = _more(len(kept), len(ranked), again, args, min(len(ranked), args.limit * 3), 3)
    return Answer(data, _table(kept) + _rest(more), following, more)


def _given(args: argparse.Namespace, *keys: str) -> list[str]:
    """The flags a command was given, to repeat in the next one.

    @param args (argparse.Namespace): the parsed command.
    @param keys (str): the flags' names.
    @return (list[str]): the flags and their values.
    """
    out = []
    for key in keys:
        value = getattr(args, key)
        if value is not None and value is not False:
            out += [f"--{key.replace('_', '-')}", *([] if value is True else [str(value)])]
    return out


def _more(
    shown: int, total: int, again: list[str], args: argparse.Namespace, limit: int, times: int = 4
) -> dict[str, Any] | None:
    """Say how much was left out and which command gets it.

    @param shown (int): the rows printed.
    @param total (int): the rows there are.
    @param again (list[str]): the command that ran.
    @param args (argparse.Namespace): the parsed command.
    @param limit (int): the limit to run it with next.
    @param times (int): how much more budget to give it.
    @return (dict[str, Any] | None): the counts and the command, or None when nothing was left out.
    """
    if shown >= total:
        return None
    raised = ["--limit", str(limit), "--budget-tokens", str(args.budget_tokens * times)]
    return {"shown": shown, "total": total, "run": cmd(*again, *raised)}


def _rest(more: dict[str, Any] | None) -> str:
    return f"\n  {more['total'] - more['shown']} more" if more else ""


async def _show(graph: SelfGraph, args: argparse.Namespace) -> Answer:
    """Show the facts on one entity, newest first.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed command.
    @return (Answer): the entity and its facts.
    """
    reader = _Reader(graph)
    e = await reader.entity(args.entity, "entity")
    old = {"include_invalidated": True} if args.history else {}
    ends = ({"from_entity": e.id}, {"to_entity": e.id})
    both = [r for end in ends for r in await _pages(graph.relations.list, **end, **old)]
    facts = sorted({(r.id, r.revision): r for r in both}.values(), key=lambda r: (_begins(r), r.id), reverse=True)
    clashes = await reader.conflicts([r for r in facts if r.is_current])
    hot = {i for c in clashes for i in c.relations}
    kept = _cut([await reader.row(r, hot) for r in facts[: args.limit]], args)
    data = {"id": e.id, "name": e.name, "type": e.type, "aliases": e.aliases or None, "facts": kept}
    following = (
        [("facts here disagree", cmd("conflicts", "--about", e.id))] if any(c.endpoint == e.id for c in clashes) else []
    )
    more = _more(len(kept), len(facts), ["show", e.id, *_given(args, "history")], args, len(facts))
    text = f"{await reader.name(e.id)}  {e.type}  {e.id}\n{_table(kept)}{_rest(more)}"
    return Answer({k: v for k, v in data.items() if v is not None}, text, following, more)


async def _list_conflicts(graph: SelfGraph, args: argparse.Namespace) -> Answer:
    """List the facts that cannot all be true now, each group with its claims newest first.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed command.
    @return (Answer): the conflicts, and the command that settles the first.
    """
    reader = _Reader(graph)
    about = await reader.entity(args.about, "about") if args.about else None
    if about is None:
        found = await reader.conflicts()
    else:
        sides = ("from_entity", "to_entity")
        on = [r for side in sides for r in await _pages(graph.relations.list, **{side: about.id})]
        found = [c for c in await reader.conflicts(on) if c.endpoint == about.id]
    rows = []
    for c in found[: args.limit]:
        held = [r for id in c.relations if (r := await graph.relations.get(id))]
        claims = sorted(held, key=lambda r: (_begins(r), r.id), reverse=True)
        rows.append(
            {
                "about": await reader.name(c.endpoint),
                "id": c.endpoint,
                "type": c.type,
                "allowed": reader.limits(c.type)[c.side],
                "claims": [await reader.row(r) for r in claims],
            }
        )
    kept = _cut(rows, args)
    if not kept:
        return Answer([], "Nothing disagrees.")
    newest = [claim["id"] for claim in kept[0]["claims"][: kept[0]["allowed"]]]
    following = [("keep the newest, if its source is right", cmd("settle", *newest, "--dry-run"))]
    more = _more(len(kept), len(found), ["conflicts", *_given(args, "about")], args, len(found))
    groups = [f"{HOT}{c['about']}{COOL}  {c['type']} allows {c['allowed']}\n{_table(c['claims'])}" for c in kept]
    text = "\n\n".join(groups) + ("\n" + _rest(more).replace("  ", "", 1) if more else "")
    return Answer(kept, text, following, more)


async def _kept_claims(reader: _Reader, ids: Sequence[str]) -> list[Relation]:
    """Read the claims to keep, refusing an id that names no fact or one already retired.

    @param reader (_Reader): the open graph.
    @param ids (Sequence[str]): the ids given.
    @return (list[Relation]): the claims.
    """
    keep = []
    for id in ids:
        r = await reader.g.relations.get(id) if id.startswith("relation:") else None
        if r is None and id.startswith("relation:"):
            with contextlib.suppress(NotFoundError):
                r = (await reader.g.relations.versions(id))[0]
        if r is None:
            raise Fail("not_found", f"no fact has the id {id!r}", field="keep", exit=1, fix=cmd("conflicts"))
        if not r.is_current:
            said = f"{id} was already retired on {_day(r.invalidated_at)}"
            raise Fail("relation_invalidated", said, field="keep", fix=cmd("relation", "versions", id))
        keep.append(r)
    return keep


def _check_count(reader: _Reader, clashes: Sequence[RelationConflict], given: int) -> None:
    """Refuse to keep more or fewer claims than the schema allows at once.

    @param reader (_Reader): the open graph.
    @param clashes (Sequence[RelationConflict]): the conflicts to settle.
    @param given (int): how many claims to keep.
    @return (None): nothing; raises Fail.
    """
    for c in clashes:
        allowed = reader.limits(c.type)[c.side]
        if given > allowed:
            raise Fail(
                "invalid_argument", f"{c.type} allows {allowed} here, not {given}", field="keep", fix=cmd("conflicts")
            )
        if given < allowed:
            said = f"{c.type} allows {allowed} here, so name every claim that is true"
            raise Fail("invalid_argument", said, field="keep", choices=c.relations)


async def _settle(graph: SelfGraph, args: argparse.Namespace) -> Answer:
    """Keep the true claims and retire their rivals from the day the kept ones began.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed command.
    @return (Answer): the plan with --dry-run, else what was done and what still disagrees.
    """
    from .tui.data import settle_as

    reader = _Reader(graph)
    ids = list(dict.fromkeys(args.keep))
    keep = await _kept_claims(reader, ids)
    clashes = [c for c in await reader.conflicts(keep) if set(ids) <= set(c.relations)]
    if not clashes:
        await _refuse_strangers(reader, keep)
        return Answer({"changed": False, "kept": ids}, "Already settled. Nothing changed.")
    _check_count(reader, clashes, len(keep))
    start = max(map(_begins, keep))
    rivals = [await graph.relations.get(i) for i in sorted({i for c in clashes for i in c.relations} - set(ids))]
    steps: list[tuple[Relation, dict[str, Any]]] = []
    for r in filter(None, rivals):
        later = _begins(r) >= start
        until = {} if later else {"until": _day(start)}
        steps.append((r, {"do": "delete" if later else "retire", **await reader.row(r), **until}))
    newer = next((s for _, s in steps if s["do"] == "delete"), None)
    if newer and not args.delete_newer:
        raise Fail(
            "newer_fact_exists",
            f"{newer['fact']} starts on or after the claim you kept, so it cannot be retired",
            field="keep",
            fix=cmd("settle", *ids, "--delete-newer", *_given(args, "source", "quote"), "--dry-run"),
        )
    plan = {"keep": [await reader.row(r) for r in keep], "steps": [s for _, s in steps]}
    lines = [f"keep    {r['fact']}, since {r.get('since', 'always')}" for r in plan["keep"]]
    for s in plan["steps"]:
        lines.append(f"{s['do']:<7} {s['fact']}" + (f", true until {s['until']}" if "until" in s else ""))
    go = cmd("settle", *ids, *_given(args, "delete_newer", "source", "quote"), "--yes")
    if args.dry_run:
        return Answer({"changed": False, "plan": plan}, "\n".join(lines), [("apply it", go)])
    asked = not args.yes
    if asked:
        confirm(args, "settle", lines, go, plan)
    evidence: Any = [{"source_id": args.source, "quote": args.quote}] if args.source else None
    retired, deleted = ([r for r, s in steps if s["do"] == do] for do in ("retire", "delete"))
    await settle_as(graph, keep, retired, deleted, evidence=evidence)
    left = len(await reader.conflicts())
    text = "" if asked else "\n".join(lines) + "\n"
    following = [("see the next one", cmd("conflicts", "--limit", "1"))] if left else []
    return Answer({"changed": True, **plan, "conflicts_left": left}, f"{text}{count(left, 'conflict')} left", following)


async def _refuse_strangers(reader: _Reader, keep: Sequence[Relation]) -> None:
    """Refuse claims that are each in a conflict but not in the same one.

    @param reader (_Reader): the open graph.
    @param keep (Sequence[Relation]): the claims to keep.
    @return (None): nothing; raises Fail.
    """
    if len(keep) > 1 and await reader.conflicts(keep):
        said = "these claims are not in the same conflict; settle one conflict at a time"
        raise Fail("invalid_argument", said, field="keep", fix=cmd("conflicts"))


async def _add(graph: SelfGraph, args: argparse.Namespace) -> Answer:
    """Write one fact with its source, or say what writing it would do.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed command.
    @return (Answer): the fact, and what it disagrees with.
    """
    reader = _Reader(graph)
    one, two = await reader.entity(args.subject, "subject"), await reader.entity(args.object, "object")
    _check_type(graph, args)
    if args.dry_run:
        return await _would_add(reader, args, one.id, two.id)
    fact: dict[str, Any] = {"from_entity": one.id, "type": args.type, "to_entity": two.id}
    if args.since:
        fact["event_time"] = args.since
    if args.quote:
        fact["evidence"] = [{"source_id": args.source, "quote": args.quote}]
    mode = "supersede" if args.supersede else "warn"
    wrote = await graph.insert.facts({"relations": [fact]}, source_id=args.source, contradiction=mode)
    r = wrote.relations[0]
    for w in wrote.warnings:
        if w.code != "contradiction":
            logging.getLogger("selfgraph").warning("%s: %s", w.code, w.message, extra={"code": w.code})
    ahead = _begins(r) if _begins(r) > datetime.now(timezone.utc) else None
    clashes = await reader.conflicts([r], ahead)
    changed = wrote.status != "unchanged"
    row = await reader.row(r, {i for c in clashes for i in c.relations})
    following = []
    if clashes and ahead is None:
        following.append(("this disagrees with another fact", cmd("conflicts", "--about", clashes[0].endpoint)))
    return Answer({"changed": changed, **row}, f"{'added' if changed else 'already here'}\n{_table([row])}", following)


def _check_type(graph: SelfGraph, args: argparse.Namespace) -> None:
    """Refuse a fact type the schema does not have, offering the one most likely meant.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed add command.
    @return (None): nothing; raises Fail.
    """
    relations = graph.schema.relations if graph.schema else []
    types = sorted(r.type for r in relations)
    known = {name for r in relations for name in (r.type, *r.aliases)}
    if not types or args.type in known or args.new_type:
        return
    said = re.sub(r"\W+", "_", args.type.upper())
    near = [t for t in types if set(t.split("_")) & set(said.split("_"))]
    near = near or difflib.get_close_matches(said, types, 1, 0.5)
    words = ["add", args.subject, near[0] if near else args.type, args.object]
    words += _given(args, "source", "quote", "since", "supersede")
    raise Fail(
        "schema_violation",
        f"the schema has no fact type {args.type!r}; --new-type adds it",
        field="type",
        choices=types,
        fix=cmd(*words, *([] if near else ["--new-type"]), "--dry-run"),
    )


async def _would_add(reader: _Reader, args: argparse.Namespace, one: str, two: str) -> Answer:
    """Say what adding a fact would do, and which facts it would disagree with.

    @param reader (_Reader): the open graph.
    @param args (argparse.Namespace): the parsed add command.
    @param one (str): the id the fact is from.
    @param two (str): the id the fact is to.
    @return (Answer): the plan and the commands that carry it out.
    """
    facts = reader.g.relations.list
    held = {r.id for r in await _pages(facts, from_entity=one, type=args.type, to_entity=two)}
    rivals: dict[str, Relation] = {}
    gone: dict[str, Relation] = {}
    start = parse_time(args.since, "since") or datetime.now(timezone.utc)
    for side, end in (("from", one), ("to", two)):
        if most := reader.limits(args.type).get(side):
            rows = [r for r in await _pages(facts, type=args.type, **{f"{side}_entity": end}) if r.id not in held]
            rivals |= {r.id: r for r in rows} if len(rows) >= most else {}
            ranked = sorted([(start, None), *((_begins(r), r) for r in rows)], key=lambda row: row[0], reverse=True)
            gone |= {r.id: r for _, r in ranked[most:] if r and not r.certified_by} if args.supersede else {}
    would = "back up a fact already here" if held else "create"
    fact = f"{await reader.name(one)} {args.type} {await reader.name(two)}"
    against = [await reader.row(r) for r in rivals.values() if r.id not in gone]
    retires = [await reader.row(r) for r in gone.values()]
    data = {"changed": False, "would": would, "fact": fact, "disagrees_with": against}
    data |= {"retires": retires} if args.supersede else {}
    run = ["add", one, args.type, two, *_given(args, "source", "quote", "since", "new_type", "supersede")]
    following = [("add it and retire what it replaces" if retires else "add it", cmd(*run))]
    if against and not args.supersede:
        following.append(("add it and retire what it replaces", cmd(*run, "--supersede")))
    clash = "".join(f"\nretires {r['fact']}" for r in retires)
    clash += "".join(f"\n{HOT}disagrees with {r['fact']}{COOL}" for r in against)
    return Answer(data, f"would {would}: {fact}{clash}", following)


def _asks(args: argparse.Namespace) -> bool:
    """Whether someone is there to answer a question, and did not ask for JSON."""
    return sys.stdin.isatty() and person() and not args.voice.json


def confirm(args: argparse.Namespace, command: str, preview: list[str], go: str, plan: Any = None) -> None:
    """Ask a person before a delete. Without one, fail with the preview and the command that goes ahead.

    @param args (argparse.Namespace): the parsed command.
    @param command (str): the command.
    @param preview (list[str]): what it would do, a line to a step.
    @param go (str): the command that does it without asking.
    @param plan (Any): the same as data.
    @return (None): nothing; raises Fail when the answer is not yes.
    """
    if _asks(args):
        print("\n".join(map(one_line, preview)) + "\n", flush=True)
        if ask("go ahead? y/N ") in ("y", "yes"):
            return
        raise Fail("confirmation_required", "not confirmed, so nothing changed", field="yes")
    raise Fail(
        "confirmation_required",
        f"{command} changes facts and needs --yes",
        field="yes",
        confirm=go,
        preview={"lines": preview, **({"plan": plan} if plan else {})},
    )


async def gate(graph: SelfGraph, args: argparse.Namespace, path: str, again: list[str], strict: bool) -> Answer | None:
    """Preview a command that deletes, and ask before it runs when someone is there to answer.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed command.
    @param path (str): the command's words.
    @param again (list[str]): the command line without --yes and --dry-run.
    @param strict (bool): refuse to run without --yes when nobody can be asked.
    @return (Answer | None): the preview with --dry-run, or None to go ahead.
    """
    if path in CONFIRMS and not args.yes and not args.dry_run and strict:
        args.dry_run = True
        counts = prune(to_jsonable(await args.func(graph, args)))
        args.dry_run = False
        lines = [
            f"{k.replace('_', ' ')}: {v}"
            for k, v in counts.items()
            if v and isinstance(v, (int, str)) and v is not True
        ]
        if path == "drop-namespace" and _asks(args):
            print("\n".join(map(one_line, lines)) + "\n", flush=True)
        else:
            confirm(args, path, lines, cmd(*again, "--yes"), counts)
        args.yes = True
    if path not in ASKS or (args.dry_run and path == "entity merge") or (not args.dry_run and (args.yes or not strict)):
        return None
    lines = [one_line(f"{path}: {await _touched(_Reader(graph), path, args)}")]
    if args.dry_run:
        return Answer({"changed": False, "would": lines}, "\n".join(lines), [("apply it", cmd(*again, "--yes"))])
    confirm(args, path, lines, cmd(*again, "--yes"))
    return None


async def _touched(reader: _Reader, path: str, args: argparse.Namespace) -> str:
    """Say in words what a delete is about to touch.

    @param reader (_Reader): the open graph.
    @param path (str): the command's words.
    @param args (argparse.Namespace): the parsed command.
    @return (str): the entity and its facts, the fact, or the title.
    """
    kind = path.split()[0]
    if path.endswith("delete-many"):
        return f"{count(len(set(args.ids)), kind)}: {', '.join(args.ids)}"
    id = args.absorbed if path == "entity merge" else args.id
    resource = {"entity": "entities"}.get(kind, f"{kind}s")
    found = await getattr(reader.g, resource).get(id)
    if found is None:
        raise Fail("not_found", f"no {kind} has the id {id!r}", field="id", exit=1, fix=cmd(kind, "list"))
    if kind == "relation":
        return await reader.sentence(found)
    if kind == "decision":
        return str(found.title)
    if kind == "preference":
        return f"{await reader.name(found.subject_entity)} {found.key} {await reader.name(found.value_entity)}"
    if kind == "source":
        return str(id)
    facts = {r.id for side in ("from_entity", "to_entity") for r in await _pages(reader.g.relations.list, **{side: id})}
    said = f"{await reader.name(id)} and the {count(len(facts), 'fact')} on it"
    return said if path == "entity delete" else f"{said}, into {await reader.name(args.survivor)}"


def wrap(result: Any, again: list[str], fields: Sequence[str] | None) -> Answer:
    """Put the result of any other command in the same form, without its empty values.

    @param result (Any): what the command returned.
    @param again (list[str]): the command line, without --cursor.
    @param fields (Sequence[str] | None): the fields asked for.
    @return (Answer): the result, the command for the next page, and a cheaper one when it was long.
    """
    said = {"text": str(result), "sources": getattr(result, "sources", "")} if isinstance(result, str) else None
    data = prune(said or to_jsonable(result))
    more, following = None, []
    rows = next((v for v in data.values() if isinstance(v, list)), None) if isinstance(data, dict) else None
    if isinstance(data, dict) and (cursor := data.pop("next_cursor", None)):
        more = {"shown": len(rows or ()), "run": cmd(*again, "--cursor", cursor)}
    if fields is None and rows and isinstance(rows[0], dict) and (cost := tokens(dump(data))) > 2000:
        cheaper = cmd(*again, "--fields", ",".join(list(rows[0])[:3]))
        following.append((f"this cost about {cost} tokens; ask for less", cheaper))
    return Answer(data, "", following, more)


def subcommands(parser: argparse.ArgumentParser) -> dict[str, argparse.ArgumentParser]:
    """The commands directly under a parser, by name.

    @param parser (argparse.ArgumentParser): the parser.
    @return (dict[str, argparse.ArgumentParser]): the parsers, empty for a command that has none.
    """
    found = next((a for a in parser._actions if isinstance(a, argparse._SubParsersAction)), None)
    return {k: v for k, v in found.choices.items() if k not in _ALIASES} if found else {}


def every(parser: argparse.ArgumentParser) -> dict[str, tuple[argparse.ArgumentParser, str]]:
    """Every command by its words, such as "relation end", with its parser and what it does.

    @param parser (argparse.ArgumentParser): the CLI parser.
    @return (dict[str, tuple[argparse.ArgumentParser, str]]): the commands, in the order they were added.
    """

    def walk(p: argparse.ArgumentParser, path: str) -> Iterator[tuple[str, tuple[argparse.ArgumentParser, str]]]:
        """Yield the commands under a parser."""
        action = next((a for a in p._actions if isinstance(a, argparse._SubParsersAction)), None)
        said = {c.dest.split(" ")[0]: c.help or "" for c in action._choices_actions} if action else {}
        for name, child in subcommands(p).items():
            here = f"{path} {name}".strip()
            if not subcommands(child) or child.get_default("func"):
                yield here, (child, SHORT.get(here) or said.get(name, "") or child.description or "")
            yield from walk(child, here)

    return dict(walk(parser, ""))


def effect(path: str) -> str:
    """What running a command can do: read, write, destructive, or server."""
    if path in FRONT:
        return FRONT[path][0]
    if path in ASKS | CONFIRMS:
        return "destructive"
    first, _, rest = path.partition(" ")
    if first in _SERVERS:
        return "server"
    return "read" if first in _READ_TOP or rest in _READS or path == "schema" else "write"


def _arguments(parser: argparse.ArgumentParser, path: str) -> list[dict[str, Any]]:
    """Describe the arguments of one command as data.

    @param parser (argparse.ArgumentParser): the command's parser.
    @param path (str): its words.
    @return (list[dict[str, Any]]): each argument's name, help, and what it takes.
    """
    listed = SETTING_KEYS if path in {*_SERVERS, "install"} else ()
    hidden = {*listed, "output", "color", "quiet", "verbose", "form", "fields", "help"}
    rows = []
    for a in parser._actions:
        if a.help == argparse.SUPPRESS or a.dest in hidden or isinstance(a, argparse._SubParsersAction):
            continue
        name = next((o for o in a.option_strings if o.startswith("--")), None) or a.metavar or a.dest
        row = {
            "name": name,
            "help": a.help or None,
            "required": a.required or None,
            "choices": list(a.choices) if a.choices else None,
            "takes_value": False if a.option_strings and a.nargs == 0 else None,
            "repeatable": a.nargs in ("+", "*") or isinstance(a, argparse._AppendAction) or None,
        }
        rows.append({k: v for k, v in row.items() if v is not None})
    return rows


def _listing(rows: Sequence[tuple[str, str]]) -> str:
    """Line up names with what each is for.

    @param rows (Sequence[tuple[str, str]]): the names and their text.
    @return (str): a line to each.
    """
    wide = max((len(name) for name, _ in rows), default=0)
    return "\n".join(f"  {name:<{wide}}  {said}".rstrip() for name, said in rows)


def guide(parser: argparse.ArgumentParser, words: Sequence[str], everything: bool = False) -> Answer:
    """Say what the commands are, or what one takes, as text and as data.

    @param parser (argparse.ArgumentParser): the CLI parser.
    @param words (Sequence[str]): a command, a group of them, settings, or nothing.
    @param everything (bool): list every command.
    @return (Answer): the help.
    """
    path, found = " ".join(words), every(parser)
    if path == "settings":
        flags = [a for a in parser._actions if a.dest in SETTING_KEYS]
        rows = [
            {"env": f"SELFGRAPH_{a.dest.upper()}", "flag": a.option_strings[0], "help": a.help or ""} for a in flags
        ]
        text = "Set these once in the environment.\n\n" + _listing([(r["env"], r["help"]) for r in rows])
        return Answer({"settings": rows}, text)
    group = {p: v for p, v in found.items() if p.startswith(f"{path} ")}
    if path in found and not group:
        leaf, said = found[path]
        args = _arguments(leaf, path)
        data = {"command": path, "summary": said, "effect": effect(path), "args": args}
        text = said + ("\n\n" + _listing([(a["name"], a.get("help", "")) for a in args]) if args else "")
        if path in FRONT:
            data["example"] = FRONT[path][1]
        return Answer(data, text, [("for example", FRONT[path][1])] if path in FRONT else [])
    if words and not group:
        raise unknown(parser, words)
    if group:
        group = {path: found[path], **group} if path in found else group
        text = _listing([(p, said) for p, (_, said) in group.items()])
        return Answer({"commands": _rows(group)}, text)
    front = {name: found[name] for name in FRONT}
    text = "selfgraph, a memory your agents share\n\n" + _listing(
        [(n, said.partition(";")[0]) for n, (_, said) in front.items()]
    )
    if everything:
        for title, tops in GROUPS.items():
            held = [(p, said) for p, (_, said) in found.items() if p.split()[0] in tops.split()]
            text += f"\n\n{title}\n{_listing(held)}"
        return Answer({"commands": _rows(found)}, text)
    text += f"\n\nOn every command\n{_listing(SHARED)}"
    data = {
        "commands": _rows(front),
        "shared": [{"name": name, "help": said} for name, said in SHARED],
        "contract": {
            "stdout": "one JSON object: ok, command, data, more, warnings, next",
            "stderr": "one JSON object on failure: ok, command, "
            "error{code,message,field,choices,hint,fix,confirm,retryable}",
            "fix": "runs as printed and never deletes; confirm does, so decide first",
            "exit": {
                "0": "done",
                "1": "ran but failed, or a check did not pass",
                "2": "fix the command and run it again",
                "130": "interrupted",
            },
            "released": "every other command answers in this form with --json",
        },
    }
    following = [("the arguments of one", cmd("help", "COMMAND")), ("all of them", cmd("help", "--all"))]
    return Answer(data, text, following)


def _rows(found: dict[str, tuple[argparse.ArgumentParser, str]]) -> list[dict[str, str]]:
    return [{"command": p, "effect": effect(p), "summary": said} for p, (_, said) in found.items()]


def unknown(parser: argparse.ArgumentParser, words: Sequence[str]) -> Fail:
    """The failure for words that name no command, with the command most likely meant.

    @param parser (argparse.ArgumentParser): the CLI parser.
    @param words (Sequence[str]): the words typed, with their arguments.
    @return (Fail): the failure.
    """
    top = subcommands(parser)
    if words[0] in top and (inside := subcommands(top[words[0]])):
        near = difflib.get_close_matches(words[1], inside, 1, 0.6) if len(words) > 1 else []
        said = f"{words[0]} needs one of its commands"
        return Fail("invalid_argument", said, choices=sorted(inside), fix=cmd("help", words[0], *near))
    near = difflib.get_close_matches(words[0], top, 1, 0.5)
    said = f"there is no command {words[0]!r}"
    if near:
        return Fail("invalid_argument", said, fix=safe([near[0], *words[1:]]))
    return Fail("invalid_argument", said, choices=list(FRONT), fix=cmd("help"))


def safe(words: Sequence[str]) -> str:
    """A corrected command to offer as a fix, which never deletes: --yes becomes --dry-run."""
    return cmd(*("--dry-run" if word == "--yes" else word for word in words))


def translate(exc: SelfGraphError, path: str, again: list[str], exit: int) -> Fail:
    """A coded error as a failure with a command that fixes it.

    @param exc (SelfGraphError): the error.
    @param path (str): the words of the command that failed.
    @param again (list[str]): its command line.
    @param exit (int): the exit code.
    @return (Fail): the failure.
    """
    message = str(exc).rstrip()
    fix = cmd("help", *path.split())
    swap = re.search(r"'(--[^']+)'.*did you mean '([^']+)'", message)
    if swap and any(word.partition("=")[0] == swap[1] for word in again):
        fix = safe([re.sub(rf"^{re.escape(swap[1])}(?==|$)", swap[2], word) for word in again])
    return Fail(exc.code, message, field=exc.field, hint=exc.hint, fix=fix, retryable=exc.retryable, exit=exit)
