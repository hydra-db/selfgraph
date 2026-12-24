from __future__ import annotations

import logging
import os
import re
import shutil
import signal
import sys
from collections import Counter, defaultdict
from collections.abc import Mapping, Sequence
from datetime import date, timedelta
from typing import Any

from ._answer import by_agent
from ._human import _diff_counts, moved_name
from ._install import RESTART
from ._look import BARS, LOGO, SHELL, Canvas, cells, clip, count, kind_ink, span
from .client import SelfGraph
from .errors import SelfGraphError
from .llm.base import summarize_error
from .models import (
    ImpactResult,
    InsertResult,
    NeighborsResult,
    Page,
    PathResult,
    Readiness,
    Relation,
    RetrievalResult,
)

_NARROW, _WIDE = 72, 120
_MOST_FACTS = 20_000
_L = 3
_PAST = ("as_of", "known_at", "at_commit", "valid_from", "valid_to", "entity", "since", "until", "cursor")
_PART = ("type", "relation_type", "source_id")


def drawable(env: Mapping[str, str], output: str | None, quiet: bool, verbose: int, tty: bool) -> bool:
    """Whether a command may draw its result: on a wide enough terminal, when no output form was asked for."""
    asked = output or env.get("SELFGRAPH_OUTPUT") or "auto"
    wide = tty and shutil.get_terminal_size().columns >= _NARROW
    return wide and asked == "auto" and not quiet and not verbose and env.get("TERM") != "dumb" and not by_agent(env)


def _page(height: int) -> Canvas:
    return Canvas(min(_WIDE, shutil.get_terminal_size().columns - 1), height, SHELL)


def _ansi(c: Canvas, color: bool) -> str:
    return c.ansi(color, os.environ.get("COLORTERM", "").lower() in ("truecolor", "24bit"))


def _print(c: Canvas, color: bool) -> str:
    """Turn a drawing into text with a blank line above it.

    @param c (Canvas): the canvas.
    @param color (bool): use color.
    @return (str): the text.
    """
    return "\n" + _ansi(c, color).strip("\n") + "\n"


def _end(c: Canvas, y: int, why: str, command: str = "selfgraph tui") -> None:
    """Write the last line of a drawing: the command to run next, and why.

    @param c (Canvas): the canvas.
    @param y (int): the row.
    @param why (str): what the command is for.
    @param command (str): the command.
    @return (None): nothing.
    """
    fits = _L + cells(command) + 1 + cells(why) <= c.width
    c.rich(_L, y, (command, "ink", "b"), (f" {why if fits else why.partition(',')[0]}", "muted"))


async def _snapshot(graph: SelfGraph) -> Any:
    """Read the graph to draw around a result, or None when it is too large to read for a drawing."""
    from .tui import data

    held = next((n for n in await graph.namespaces() if n.namespace == graph.namespace), None)
    return await data.load(graph) if held is None or held.relations <= _MOST_FACTS else None


async def drawn(graph: SelfGraph | None, result: Any, args: Any) -> str | None:
    """Draw a command's result for the terminal, in the look of selfgraph tui.

    @param graph (SelfGraph | None): the open graph.
    @param result (Any): what the command returned.
    @param args (argparse.Namespace): the parsed command.
    @return (str | None): the drawing, or None for a result that prints as text.
    """
    if not getattr(args, "drawn", False) or graph is None:
        return None
    c: Canvas | None = None
    if isinstance(result, PathResult):
        c = _path(result)
    elif isinstance(result, NeighborsResult):
        c = _neighbors(result)
    elif impact := getattr(args, "impact", None):
        c = _impact(impact)
    elif isinstance(result, dict) and args.command == "sync":
        c = _synced(result)
    elif any(getattr(args, key, None) for key in _PAST):
        return None
    elif isinstance(result, Readiness) and result.ready:
        c = _ready(result, await _snapshot(graph))
    elif isinstance(result, InsertResult):
        c = _written(result, await _snapshot(graph))
    elif isinstance(result, RetrievalResult) and args.query and not args.numbered:
        if any(getattr(args, key, None) for key in _PART):
            return None
        c = await _proof(graph, result, " ".join(args.query))
    elif isinstance(result, Page) and args.command == "relation" and args.type and not result.next_cursor:
        c = _lanes(result.items, await _snapshot(graph))
    return _print(c, args.color) if c else None


def _path(result: PathResult) -> Canvas | None:
    """Draw a path as one line with a stop to an entity, the fact between two written above it."""
    from .tui.data import clean, words

    stops = [result.start, *(step.entity for step in result.steps)]
    c = _page(10)
    gap = min(33, (c.width - _L - 18) // max(1, len(stops) - 1))
    if not result.found or len(stops) < 2 or gap < 18:
        return None
    c.wire([(_L, 3), (_L + gap * (len(stops) - 1), 3)], "line")
    for i, stop in enumerate(stops):
        x = _L + i * gap
        c.put(x, 3, "■", kind_ink(stop.type))
        c.put(x, 4, clip(clean(stop.name), gap - 2), looks="b")
        c.put(x, 5, clip(clean(stop.type), gap - 2), "muted")
        if i:
            step = result.steps[i - 1]
            text = words(step.relation.type) + (" ▸" if step.direction == "out" else "")
            text = clip(text if step.direction == "out" else f"◂ {text}", gap - 4)
            c.put(x - gap + (gap - cells(text)) // 2, 2, text, "muted")
    ends = f"  shortest way from {clean(stops[0].name)} to {clean(stops[-1].name)}"
    c.rich(_L, 7, (count(len(stops) - 1, "stop"), "ink", "b"), (ends, "muted"))
    _end(c, 9, "to open the full map")
    return c


def _neighbors(result: NeighborsResult) -> Canvas:
    """Draw what is joined to an entity as branches, one to a kind of fact, and what is further out by hop."""
    from .tui.data import clean, words

    names = {n.entity.id: n.entity for n in result.neighbors}
    near = {n.entity.id for n in result.neighbors if n.distance == 1}
    rows: dict[str, dict[str, None]] = defaultdict(dict)
    for r in result.relations:
        if r.from_entity == result.start.id and r.to_entity in near:
            rows[words(r.type)][r.to_entity] = None
        elif r.to_entity == result.start.id and r.from_entity in near:
            rows[f"{words(r.type)} it"][r.from_entity] = None
    for n in result.neighbors:
        if n.distance > 1:
            rows[f"{n.distance} hops away"][n.entity.id] = None
    if not rows:
        c = _page(4)
        c.rich(_L, 1, ("■ ", kind_ink(result.start.type)), (clean(result.start.name), "ink", "b"))
        c.put(_L + 2, 2, "is joined to nothing", "muted")
        return c
    name = clip(clean(result.start.name), 28)
    trunk = _L + 2 + cells(name) + 3
    wide = max(map(cells, rows))
    x0 = trunk + 5 + wide + 3
    room = _page(1).width
    laid: list[tuple[str, list[list[str]]]] = []
    for label, ids in rows.items():
        lines: list[list[str]] = [[]]
        used = x0
        for id in ids:
            size = cells(clean(names[id].name)) + 5
            if used + size > room and lines[-1]:
                lines.append([])
                used = x0
            lines[-1].append(id)
            used += size
        laid.append((label, lines))
    c = _page(4 + sum(len(lines) + 1 for _, lines in laid) + result.truncated)
    y = 1
    c.rich(_L, 1, ("■ ", kind_ink(result.start.type)), (name, "ink", "b"))
    c.wire([(trunk - 2, 1), (trunk + 3, 1)], "line")
    for label, lines in laid:
        if y > 1:
            c.wire([(trunk, 1), (trunk, y), (trunk + 3, y)], "line")
        c.put(trunk + 5, y, label, "muted")
        for ids in lines:
            x = x0
            for id in ids:
                x = c.put(x, y, "■ ", kind_ink(names[id].type))
                x = c.put(x, y, clip(clean(names[id].name), room - x)) + 3
            y += 1
        y += 1
    if result.truncated:
        c.put(_L, y, "there are more, raise --limit to see them", "muted")
        y += 1
    _end(c, y + 1, "to keep walking")
    return c


def _impact(result: ImpactResult) -> Canvas | None:
    """Draw how much a code entity reaches as a bar to a hop, the tallest named."""
    from .tui.data import clean

    if not result.reached:
        return None
    sizes = Counter(item.distance for item in result.reached)
    c = _page(14)
    hops = min(max(sizes), (c.width - 40) // 5)
    top, busiest = max(sizes.values()), max(sizes, key=lambda n: (sizes[n], -n))
    plus = "+" if result.truncated else ""
    name = clean(result.start.name)
    x = c.put(_L, 1, f"{name} reaches {len(result.reached):,}{plus}", looks="b")
    c.put(x + 2, 1, f"through {count(max(sizes), 'hop')}", "muted")
    for hop in range(1, hops + 1):
        x, left, fg = 3 + hop * 5, max(1, round(sizes[hop] / top * 48)), "code" if hop == busiest else "muted"
        for y in range(8, 2, -1):
            if left > 0:
                c.put(x, y, "█" if left >= 8 else BARS[left - 1], fg)
            left -= 8
        c.right(x, 9, str(sizes[hop]), fg, "b" * (hop == busiest))
        c.right(x, 10, str(hop), "faint")
    x = 8 + hops * 5
    c.put(x, 9, "calls", "muted")
    c.put(x, 10, "hop", "faint")
    place, most = Counter(
        clean(str(i.entity.properties.get("path") or i.entity.type)) for i in result.reached if i.distance == busiest
    ).most_common(1)[0]
    c.put(x, 3, f"{sizes[busiest]} at hop {busiest}", "code", "b")
    c.put(x, 4, clip(f"{most} in {place}", c.width - x), "muted")
    _end(c, 12, "to open the rings, then 9")
    return c


def _dots(c: Canvas, x: int, y: int, size: int) -> None:
    """Write how many facts a source added, and a square to each.

    @param c (Canvas): the canvas.
    @param x (int): the column.
    @param y (int): the row.
    @param size (int): how many facts.
    @return (None): nothing.
    """
    c.right(x, y, str(size), "muted")
    room = (c.width - x - 3) // 2
    c.put(x + 2, y, " ".join("▪" * min(size, room)) + ("…" if size > room else ""), "muted")


def _change(c: Canvas, y: int, status: str, name: str, size: int, note: str = "") -> None:
    """Write one line for a source that a sync changed.

    @param c (Canvas): the canvas.
    @param y (int): the row.
    @param status (str): what happened to it.
    @param name (str): its name.
    @param size (int): how many facts.
    @param note (str): a remark in place of the count.
    @return (None): nothing.
    """
    c.put(_L, y, "○" if status != "failed" else "●", "faint" if status != "failed" else "orange")
    x = c.put(_L + 3, y, f"{status:<8}", "muted" if status != "failed" else "hot")
    c.put(x + 1, y, clip(name, 40))
    if note:
        c.put(x + 44, y, clip(note, c.width - x - 44), "muted")
    elif size:
        _dots(c, x + 46, y, size)


def _synced(result: dict[str, Any]) -> Canvas | None:
    """Draw a sync as a line to a changed source, with a square to a fact it added."""
    from .tui.data import clean

    changed = [s for s in result["sources"] if s["status"] != "unchanged"]
    c = _page(len(changed) + 5)
    for y, source in enumerate(changed, 1):
        name = moved_name(source["source_id"], source.get("moved_from"))
        _change(c, y, source["status"], clean(name), (_diff_counts(source) or {}).get("added", 0))
    y = len(changed) + (2 if changed else 1)
    same = len(result["sources"]) - len(changed) + (result.get("counts") or {}).get("unchanged", 0)
    said = f"{count(len(changed), 'source')} changed" if changed else "nothing changed"
    c.rich(_L, y, (said, "ink", "b"), (f"  {same} already saved" if same else "", "muted"))
    _end(c, y + 2, "to play it back, then 6")
    return c


def watch_line(line: str, args: Any) -> str:
    """Draw one line of sync --watch or code index --watch, or give it back when the output is not drawn."""
    found = re.fullmatch(r"(\w+) (.*?)(?: \((\d+) added, (\d+) kept, (\d+) retired\))?", line)
    if not getattr(args, "drawn", False) or found is None:
        return line
    from .tui.data import clean

    status, name, added, _, retired = found.groups()
    if status == "watching":
        return watching(clean(name), args)
    c = _page(1)
    note = f"{retired} retired" if retired and retired != "0" and added == "0" else ""
    _change(c, 0, status, clean(name), int(added or 0), note)
    return _ansi(c, args.color)


def watching(what: str, args: Any) -> str:
    """The line that says a watch is running, or "" when the output is not drawn."""
    if not getattr(args, "drawn", False):
        return ""
    c = _page(3)
    c.put(_L, 1, "●")
    c.rich(_L + 3, 1, ("now      ", "ink", "b"), (f"watching {what}", "ink", "b"), ("  ctrl c stops", "muted"))
    return _ansi(c, args.color).rstrip("\n")


def _ready(result: Readiness, found: Any) -> Canvas:
    """Draw readiness as a square to a fact, oldest first, with the ones that disagree in orange."""
    from .tui.data import begins

    counts = result.counts or {}
    nouns = {"entities": "entity", "relations": "fact", "decisions": "decision"}
    held = [(counts.get(key), noun) for key, noun in nouns.items()]
    lint = result.lint
    room = _page(1).width - 6
    facts = sorted(found.live, key=begins) if found else []
    each = max(1, -(-len(facts) // (room * 4)))
    squares = [facts[i : i + each] for i in range(0, len(facts), each)]
    lines = -(-len(squares) // room)
    c = _page(9 + lines + len(lint))
    said = ", ".join(count(n, noun) for n, noun in held if isinstance(n, int) and (n or noun != "decision"))
    c.rich(_L, 1, ("ready", "ink", "b"), (f"  {said}", "text"))
    c.put(_L, 2, clip(f"namespace {result.namespace} on {result.store}", room), "muted")
    y = 4
    if facts:
        torn = {r.id for case in found.cases for r in case.relations}
        for i, square in enumerate(squares):
            age = "track" if i * 3 < len(squares) else "muted" if i * 3 < len(squares) * 2 else "ink"
            hot = any(r.id in torn for r in square)
            c.put(_L + i % room, y + i // room, "▪", "orange" if hot else age)
        y += lines + 1
        if torn:
            place = count(len(found.cases), "place")
            c.put(_L, y, f"{count(len(torn), 'fact')} disagree in {place}", "hot", "b")
        else:
            c.put(_L, y, "no two facts disagree", looks="b")
        note = "oldest first" + (f", one square is {each} facts" if each > 1 else "")
        c.put(_L + 36, y, note, "muted")
        y += 1
    for issue in lint:
        c.rich(_L, y, (f"{issue.code.replace('_', ' ')}  ", "muted"), (str(issue.count), "ink"))
        y += 1
    _end(c, y + 1, "to walk the wall, then 4")
    return c


def _written(result: InsertResult, found: Any) -> Canvas | None:
    """Draw what an upsert saved at the end of the history it joined, with a branch where it disagrees.

    @param result (InsertResult): the upsert's result.
    @param found (Snapshot | None): the loaded graph.
    @return (Canvas | None): the drawing, or None when there is no history to draw.
    """
    from .tui import data

    if found is None:
        return None
    fresh = {r.id for r in (*result.relations, *result.decisions, *result.preferences)}
    writes = data.history(found)
    mine = [w for w in writes if fresh & {r.id for r in (*w.facts, *w.decisions, *w.preferences)}]
    if not mine:
        return None
    shown = sorted({id(w): w for w in [*mine[:5], *writes[:3]]}.values(), key=lambda w: (w.at, w.source))
    clashes = {}
    for w in shown:
        pairs = [pair for r in w.facts if r.id in fresh and (pair := data.rival(found, r))]
        news = [p for p in pairs if p[0].relations[0].id in {r.id for r in w.facts}]
        clashes[id(w)] = [data.also(found, *p) for p in news[:2]]
    c = _page(9 + 2 * len(shown) + sum(map(len, clashes.values())))
    rest = [w for w in writes if all(w is not s for s in shown)]
    y = 1
    rows = []
    if rest:
        c.put(11, y, f"{count(len(rest), 'other write')}, {count(sum(w.size for w in rest), 'fact')}", "muted")
        rows.append((y, "○", "faint"))
        y += 2
    edge = min(c.width - 3, 98)
    for w in shown:
        new = any(w is m for m in mine)
        rows.append((y, "◇" if w.decisions else "●", "ink" if new else "faint"))
        c.put(11, y, data.day(w.at, long=False), "muted")
        size = "decision" if w.decisions and not w.size else count(w.size, "fact")
        c.put(19, y, clip(w.title, edge - 21 - len(size)), "ink" if new else "muted")
        c.right(edge, y, size, "muted")
        for n, text in enumerate(clashes[id(w)], 1):
            c.put(19, y + n, clip(text, edge - 19), "hot")
        y += 2 + len(clashes[id(w)])
    c.wire([(4, rows[0][0]), (4, rows[-1][0])], "faint")
    for (at, *_), w in zip(rows[bool(rest) :], shown, strict=True):
        if clashes[id(w)]:
            c.wire([(4, at), (7, at), (7, at + 1)], "orange")
            c.put(7, at + 1, "●", "orange")
    for at, mark, fg in rows:
        c.put(4, at, mark, fg)
    c.rich(_L, y, (_tally(result), "ink", "b"), (_open(found), "hot"))
    _end(c, y + 2, "to see the whole history")
    return c


def _tally(result: InsertResult) -> str:
    """Count what an insert created and changed, such as "2 entities and 1 fact created, 1 fact updated"."""
    from .tui.data import listed

    nouns = {"entities": "entity", "relations": "fact", "preferences": "preference", "decisions": "decision"}
    parts = []
    for verb in ("created", "updated"):
        made = [count(n, noun) for kind, noun in nouns.items() if (n := result.outcomes.get(kind, {}).get(verb, 0))]
        parts += [f"{listed(made)} {verb}"] if made else []
    return ", ".join(parts) or "nothing new, all of it was already saved"


def _open(found: Any) -> str:
    return f"   {count(len(found.cases), 'conflict')} to settle" if found.cases else ""


async def _proof(graph: SelfGraph, result: RetrievalResult, question: str) -> Canvas | None:
    """Draw an answer as claims, each joined by a line to the sentence of a source that says it.

    @param graph (SelfGraph): the open graph.
    @param result (RetrievalResult): what the question retrieved.
    @param question (str): the question.
    @return (Canvas | None): the drawing, or None when nothing was found.
    """
    from .tui import data

    found = await _snapshot(graph)
    proof = await data.prove(graph, found, question, result=result) if found else None
    if proof is None or not proof.claims:
        return None
    claims, first = proof.claims, 3 if proof.decision else 1
    backed = [i for i in reversed(range(len(claims))) if claims[i].source]
    quotes = {i: (claims[i].source, claims[i].lines[claims[i].at[0]] if claims[i].lines else "") for i in backed}
    rows = {quote: n for n, quote in enumerate(dict.fromkeys(quotes.values()))}
    c = _page(first + len(claims) + 2 * len(rows) + 5)
    if d := proof.decision:
        gone = d.status == "reversed"
        x = c.put(_L, 1, clip(data.clean(d.title), c.width - 46), "muted", "s" if gone else "")
        c.put(x + 2, 1, f"decided {data.day(data.begins(d))}{', reversed' if gone else ''}", "muted")
    wide = min(24, max((cells(claims[i].source) for i in backed), default=0))
    top = first + len(claims) + 1
    for i, claim in enumerate(claims):
        c.put(_L, first + i, clip(claim.text, c.width - 24), looks="b")
    for i in backed:
        claim, wire, y = claims[i], c.width - 6 - 3 * i, top + 2 * rows[quotes[i]]
        c.put(_L, y, clip(data.clean(claim.source), wide), looks="u")
        said = f"“{quotes[i][1]}”" if claim.lines else "names it, in no one sentence"
        said = clip(said, c.width - 6 - 3 * len(claims) - wide - 9)
        end = c.put(_L + wide + 3, y, said, "text" if claim.lines else "muted")
        start = _L + cells(clip(claim.text, c.width - 24)) + 1
        c.wire([(start, first + i), (wire, first + i), (wire, y), (end + 1, y)], "line")
    _end(c, top + 2 * len(rows), "to walk the proof, or --output text for the context an agent reads")
    return c


def _lanes(items: Sequence[Relation], found: Any) -> Canvas | None:
    """Draw the facts of one type over time, a lane to each, with the ones that overlap in orange.

    @param items (Sequence[Relation]): the facts.
    @param found (Snapshot | None): the loaded graph.
    @return (Canvas | None): the drawing, or None when there are too many to draw or none.
    """
    from .tui import data

    if found is None or not 0 < len(items) <= 24:
        return None
    subject = len({r.to_entity for r in items}) >= len({r.from_entity for r in items})
    groups: dict[str, list[Relation]] = defaultdict(list)
    for r in sorted(items, key=data.begins):
        groups[r.to_entity if subject else r.from_entity].append(r)
    torn = {r.id: case for case in found.cases for r in case.relations}
    ordered = sorted(groups.items(), key=lambda g: (any(r.id in torn for r in g[1]), data.begins(g[1][0])))
    first = data.on(min(map(data.begins, items)))
    ends = [data.on(d) for r in items for d in (data.begins(r), r.invalidated_at) if d]
    last = max(ends) + timedelta(days=max(3, (max(ends) - first).days // 8))
    c = _page(8 + len(items) + 2 * sum(len(g) > 1 for g in groups.values()) + len(found.cases))
    x0, x1 = 26, c.width - 3

    def at(d: date) -> int:
        return x0 + round((d - first).days / max(1, (last - first).days) * (x1 - x0))

    month, free = first.replace(day=1), 0
    while month < last:
        if (x := at(max(first, month))) >= free and x < x1 - 4:
            free = c.put(x, 1, f"{month:%b}" if month.month > 1 or not free else f"{month:%Y}", "muted") + 3
        month = (month + timedelta(days=32)).replace(day=1)
    y, notes = 3, []
    for id, rows in ordered:
        y += len(rows) > 1
        c.put(_L, y, clip(found.name(id), x0 - 5))
        for r in rows:
            case = torn.get(r.id)
            since = data.on(data.begins(case.relations[0])) if case else None
            newest = bool(case and case.relations[0].id == r.id)
            line, fg = ("orange", "hot") if newest else ("ink", "ink") if r.is_current else ("track", "muted")
            stop = data.on(r.invalidated_at) if r.invalidated_at else None
            hot = at(since) if since else None
            name = found.name(r.from_entity if subject else r.to_entity)
            start = at(data.on(data.begins(r)))
            span(c, start, at(stop) if stop else x1, y, name, line=line, fg=fg, ended=stop, hot_from=hot)
            y += 1
            if newest and case:
                notes.append(f"{found.name(id)} has {len(case.relations)} at once since {data.day(since or first)}")
    for n, note in enumerate(notes, 1):
        c.put(_L, y + n, note, "hot", "b")
    _end(c, y + len(notes) + 2, "to read any past day, then 5, or --output text for the ids")
    return c


def wrote(lines: Sequence[str]) -> tuple[list[tuple[str, str, str, str]], list[str]]:
    """Read what install printed as rows of agent, verb, file or folder, and what the file does.

    @param lines (Sequence[str]): what install printed, one "agent: verb path" to a line.
    @return (tuple[list[tuple[str, str, str, str]], list[str]]): the rows, and the lines that say something else.
    """
    rows: dict[tuple[str, str], tuple[str, str]] = {}
    rest = []
    for line in lines:
        m = re.fullmatch(r"([\w-]+): (wrote|unchanged) (.+)", line)
        if m is None:
            rest += [] if line == RESTART else [line]
            continue
        agent, verb, path = m.groups()
        before, skill, _ = path.partition("skills/selfgraph")
        role = "starts the memory server"
        if skill:
            role = "teaches it how to use the graph"
        elif path.endswith((".md", ".mdc")):
            role = "tells it to recall first and save after"
        key = agent, before + skill if skill else path
        rows[key] = max(verb, rows.get(key, (verb, role))[0]), role
    return [(agent, verb, path, role) for (agent, path), (verb, role) in rows.items()], rest


def installed(lines: list[str], color: bool) -> str | None:
    """Draw what install wrote for each agent and what each file does, or None when it did anything else.

    @param lines (list[str]): what install did, one "agent: verb path" to a line.
    @param color (bool): use color.
    @return (str | None): the drawing.
    """
    rows, rest = wrote(lines)
    if rest or not rows:
        return None
    agents = list(dict.fromkeys(agent for agent, *_ in rows))
    c = _page(6 + len(rows) + len(agents))
    c.put(_L, 1, LOGO)
    named = " and ".join([", ".join(agents[:-1]), agents[-1]] if len(agents) > 1 else agents)
    c.put(_L + 3, 1, f"{named} now {'remember' if len(agents) > 1 else 'remembers'} this project", looks="b")
    c.put(_L + 3, 2, f"restart {'them' if len(agents) > 1 else 'it'} once to load the memory", "muted")
    y, wide = 3, min(44, max(cells(path) for _, _, path, _ in rows))
    before = ""
    for agent, verb, path, role in rows:
        y += agent != before
        before = agent
        c.put(_L + 3, y, f"{verb:<9}", "muted")
        c.put(_L + 14, y, clip(path, wide))
        c.put(_L + 17 + wide, y, role, "muted")
        y += 1
    _end(c, y + 1, "to watch it save, six lines under your agent", "selfgraph tui --strip")
    return _print(c, color)


def ask(prompt: str) -> str | None:
    """Read an answer from the terminal, where ctrl c stops at once though an event loop is running.

    @param prompt (str): the question.
    @return (str | None): the answer, or None at the end of the input.
    """
    before = signal.signal(signal.SIGINT, signal.default_int_handler)
    try:
        return input(prompt).strip().lower()
    except EOFError:
        return None
    finally:
        signal.signal(signal.SIGINT, before)


async def settle_now(graph: SelfGraph | None, result: Any, args: Any) -> None:
    """Offer to settle the conflict an upsert just made, when it made exactly one and a person is at the keyboard.

    @param graph (SelfGraph | None): the open graph.
    @param result (Any): what the command returned.
    @param args (argparse.Namespace): the parsed command.
    @return (None): nothing.
    """
    if graph is None or not (isinstance(result, InsertResult) and sys.stdin.isatty()):
        return
    try:
        found = await _snapshot(graph)
    except Exception as exc:  # noqa: BLE001
        logging.getLogger("selfgraph").debug("could not offer to settle: %s", summarize_error(exc))
        return
    if found is None:
        return
    from pathlib import Path

    from .studio.server import _person
    from .tui import data

    fresh = {r.id for r in result.relations if r.outcome == "created"}
    cases = [case for case in found.cases if case.relations[0].id in fresh]
    if len(cases) != 1 or len(cases[0].relations) != 2:
        return
    case = cases[0]
    new, old = case.relations
    names = [found.name(case.value(r)) for r in case.relations]
    gap, verb = ("______", "orange"), (f" {data.words(case.type)} ", "muted")
    subject = (found.name(case.subject), "ink", "b")
    c = _page(8)
    c.rich(_L, 0, ("▪ ", "orange"), *((subject, verb, gap) if case.side == "from" else (gap, verb, subject)))
    wide = min(40, max(map(cells, names)))
    for n, r in enumerate(case.relations):
        c.put(_L + 2, 2 + n, str(n + 1), looks="b")
        x = c.put(_L + 5, 2 + n, clip(names[n], wide), looks="b")
        since = f"{data.day(data.begins(r))}, {found.source(r.id) or 'no source'}"
        c.put(max(x, _L + 5 + wide) + 3, 2 + n, since, "muted")
    fate = "deletes" if data.fates([new], case)[1] else "retires"
    keys = [("enter", f"keeps {names[0]} and {fate} {names[1]}")]
    keys += [("2", f"keeps {names[1]} and deletes {names[0]}"), ("s", "leaves both, to settle later")]
    for n, (key, does) in enumerate(keys, 5):
        c.put(_L, n, key, looks="b")
        c.put(_L + 7, n, clip(does, c.width - 12), "muted")
    print(_print(c, args.color), flush=True)
    try:
        answer = ask("   › ")
    except KeyboardInterrupt:
        answer = None
    if answer is None:
        print()
    if answer not in ("", "1", "2"):
        return
    keep = old if answer == "2" else new
    try:
        await data.settle(graph, [keep], case, _person(Path.cwd()))
    except SelfGraphError as exc:
        print(f"{exc}. Settle it in selfgraph tui", file=sys.stderr)
        return
    c = _page(2)
    c.rich(_L, 0, ("Settled. ", "leaf", "b"), (f"{names[keep is old]} is true now.", "ink"))
    print(_print(c, args.color), flush=True)
