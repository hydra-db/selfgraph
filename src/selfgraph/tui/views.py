from __future__ import annotations

import math
import time
from collections import Counter, defaultdict
from collections.abc import Callable, Iterator
from datetime import date, datetime, timedelta, timezone
from itertools import pairwise
from typing import TYPE_CHECKING, Any

from .._install import AGENTS
from .._look import LOGO, Canvas, Part, cells, clip, count, kind_ink, mix, span, trace, wrap
from ..models import Relation
from . import data
from .data import Case, Edge, Slot, Snapshot, Write, begins, clean, day, on, words

if TYPE_CHECKING:
    from .app import GraphApp
    from .launch import Launch

Keys = list[tuple[str, str]]
_LEFT = 3
_FACT = 36


class View:
    name = ""
    about = ""
    tab = ""

    def __init__(self, app: GraphApp) -> None:
        self.app = app
        self._moves: dict[str, tuple[float, float]] = {}

    @property
    def found(self) -> Snapshot:
        return self.app.snapshot

    @property
    def moving(self) -> bool:
        now = time.monotonic()
        return any(now < start + length for start, length in self._moves.values())

    def begin(self, name: str, seconds: float, wait: float = 0) -> None:
        """Start a movement, unless the terminal asked for none."""
        if self.app.animation_level != "none":
            self._moves[name] = (time.monotonic() + wait, seconds)

    def share(self, name: str) -> float:
        """How far a movement has gone, from 0 to 1, where one never started is done."""
        start, length = self._moves.get(name, (0.0, 0.0))
        return min(1.0, max(0.0, (time.monotonic() - start) / length)) if length else 1.0

    def opened(self) -> None: ...

    def loaded(self) -> None: ...

    def hints(self) -> Keys:
        return []

    def key(self, key: str) -> bool:
        return False

    def click(self, x: int, y: int) -> None: ...

    def tick(self) -> None: ...

    def draw(self, c: Canvas) -> None:
        raise NotImplementedError


def header(c: Canvas, title: str, sub: str, right: str = "", under: str = "", fg: str = "ink") -> None:
    """Write a view's two-line heading, and what matters about it on the right."""
    edge = c.width - 4
    c.put(_LEFT, 1, clip(title, edge - _LEFT - cells(right) - 1), looks="b")
    c.put(_LEFT, 2, clip(sub, edge - _LEFT - cells(under) - 1), "muted")
    if cells(right) < edge - 12:
        c.right(edge, 1, right, fg, "b")
    if cells(under) < edge - 12:
        c.right(edge, 2, under, "muted")


def short(name: str, width: int) -> str:
    """Shorten a name to whole words that fit, such as a first name, and cut it only when one word is too long."""
    parts = name.split()
    while len(parts) > 1 and cells(" ".join(parts)) > width:
        parts.pop()
    return clip(" ".join(parts), width)


def step(at: int, by: int, size: int) -> int:
    return max(0, min(size - 1, at + by))


def grown(share: float, size: int) -> int:
    return max(1, round(share * size))


class History(View):
    name, about = "history", "every note and decision, newest first"
    tab = "History"

    def __init__(self, app: GraphApp) -> None:
        super().__init__(app)
        self.writes: list[Write] = []
        self.at = self.top = 0
        self._rows: list[tuple[int, int]] = []
        self._band = (0, 0, 0)
        self._home: dict[str, int] = {}
        self._ended: dict[str, list[Relation]] = {}
        self._moved: list[tuple[int, int]] = []

    @property
    def _empty(self) -> Connect | None:
        """The view that connects an agent, which stands in for a history with nothing in it."""
        return self.app.connect if not self.writes and self.app.as_of is None else None

    def held(self) -> dict[int, int]:
        """How many facts each row on screen stands for, by its line."""
        known = {i: self.writes[i].size for _, i in self._rows if i >= 0}
        known[-1] = sum(w.size for w in self.writes[: self.top])
        known[-2] = sum(w.size for w in self.writes) - sum(known.values())
        return {y: known.get(i, 0) for y, i in self._rows}

    @property
    def foot(self) -> int:
        """The line of the oldest write on screen."""
        return self._rows[-1][0] if self._rows else 6

    def climb(self, c: Canvas, launch: Launch) -> None:
        launch.mask(c, self._rows, self._band, self.held())

    def loaded(self) -> None:
        """Group the writes again, staying on the one that was open."""
        here = self.writes[self.at] if self.writes else None
        self.writes = data.history(self.found)
        self._home = {r.id: i for i, w in enumerate(self.writes) for r in w.facts}
        self._ended, moved = defaultdict(list), set()
        for old in self.found.gone:
            if new := data.replacement(self.found, old):
                self._ended[new.id].append(old)
                if new.id in self._home and old.id in self._home:
                    moved.add((self._home[new.id], self._home[old.id]))
        self._moved = sorted(moved)
        same = (i for i, w in enumerate(self.writes) if here and (w.source, w.version) == (here.source, here.version))
        self.at = next(same, None) or 0
        if here is None and self.found.cases:
            newest = {case.relations[0].id for case in self.found.cases}
            self.at = next((i for i, w in enumerate(self.writes) if newest & {r.id for r in w.facts}), 0)

    def opened(self) -> None:
        self.begin("lane", 0.7)

    def _case(self) -> Case | None:
        """The conflict the open write is part of, or None."""
        ids = {r.id for r in self.writes[self.at].facts} if self.writes else set()
        return next((c for c in self.found.cases if ids & {r.id for r in c.relations}), None)

    def hints(self) -> Keys:
        """The keys of the view and what each does now.

        @return (Keys): each key and what it does.
        """
        if self._empty:
            return self._empty.hints()
        act = "fix this conflict" if self._case() else "open it"
        return [
            ("↑↓", "choose"),
            ("enter", act),
            ("/", "search"),
            ("t", "go back to this day"),
            ("o", "open the source"),
            *([("a", "connect another agent")] if self.app.joined else []),
        ]

    def key(self, key: str) -> bool:
        """Act on a key.

        @param key (str): the key.
        @return (bool): whether the view used it.
        """
        if self._empty:
            return self._empty.key(key)
        if key == "a":
            self.app.connect.choose()
            self.app.show("connect")
            return True
        if not self.writes:
            return False
        moves = {"up": -1, "k": -1, "down": 1, "j": 1, "pageup": -8, "pagedown": 8, "home": -(10**9), "end": 10**9}
        write = self.writes[self.at]
        if key in moves:
            self.at = step(self.at, moves[key], len(self.writes))
            self.begin("lane", 0.35)
        elif key == "enter":
            if case := self._case():
                self.app.settle_case(case)
            elif write.decisions:
                self.app.ask_about(write.decisions[0])
            elif write.facts:
                self.app.walk(write.facts[0].from_entity)
            else:
                self.app.walk(write.preferences[0].subject_entity)
        elif key == "t":
            self.app.read_day(write.at)
        elif key == "o":
            self.app.open_source(write.version, write.source)
        else:
            return False
        return True

    def click(self, x: int, y: int) -> None:
        """Pick what was clicked, or open it when it was picked.

        @param x (int): the column.
        @param y (int): the row.
        @return (None): nothing.
        """
        if self._empty:
            return self._empty.click(x, y)
        hit = next((i for row, i in self._rows if row == y and i >= 0), None)
        if hit is not None and hit == self.at:
            self.key("enter")
        elif hit is not None:
            self.at = hit
        return None

    def _lines(self, write: Write) -> list[list[Part]]:
        """What the open write brought: its facts, a line for one in conflict, and the facts it replaced."""
        found = self.found
        lines: list[list[Part]] = []
        ids = dict.fromkeys(r.id for r in write.facts)
        facts = sorted(write.facts, key=lambda r: (data.rival(found, r) is None, not r.is_current))
        for r in facts[:3]:
            lines.append(
                [
                    ("+ ", "leaf", "b"),
                    (found.name(r.from_entity), "ink"),
                    (f" {words(r.type)} ", "muted"),
                    (found.name(r.to_entity), "ink"),
                ]
            )
            if pair := data.rival(found, r):
                lines.append([("! ", "hot", "b"), (data.also(found, *pair), "hot")])
        for old in (old for id in ids for old in self._ended.get(id, ())):
            if old.invalidated_at is None:
                continue
            said = f"{found.sentence(old)} retired, still true for dates before {day(old.invalidated_at)}"
            lines.append([("- ", "muted", "b"), (said, "muted")])
        lines += [[("+ ", "leaf", "b"), (data.likes_text(found, p), "ink")] for p in write.preferences[:2]]
        for d in write.decisions:
            why = wrap(clean(d.rationale or d.summary or ""), max(20, self.app.size.width - 28), 2)
            told: list[list[Part]] = [[(line, "text")] for line in why]
            lines = told + lines
        more = write.size - len(facts[:3]) - len(write.preferences[:2])
        rest: list[list[Part]] = [[(f"and {count(more, 'more fact')}", "muted")]] if more > 0 else []
        return lines[:5] + rest

    def draw(self, c: Canvas) -> None:
        """Draw the view.

        @param c (Canvas): the canvas.
        @return (None): nothing.
        """
        if self._empty:
            return self._empty.draw(c)
        found, now = self.found, len(self.found.live)
        retired = len(found.gone)
        open_ = len(found.cases)
        right = f"{count(open_, 'conflict')} to fix, press {self.app.number('settle')}" if open_ else "no conflicts"
        c.put(_LEFT, 1, LOGO)
        title = "SelfGraph" + (f"  {self.app.where}" if self.app.where else "")
        c.put(_LEFT + 3, 1, clip(title, c.width - 30), looks="b")
        c.right(c.width - 4, 1, right, "hot" if open_ else "ink", "b")
        when = f"on {day(found.as_of)}" if found.as_of else "now"
        total = f"{count(now, 'fact')} true {when}" + (f", {retired:,} retired" if retired else "")
        x = c.right(c.width - 4, 2, clip(total, c.width - 20), "muted")
        c.put(_LEFT + 3, 2, clip(self.about, x - _LEFT - 5), "muted")
        if not self.writes:
            c.put(_LEFT, 5, "Nothing was saved yet on that day.", looks="b")
            return None
        lines = self._lines(self.writes[self.at])
        quote = self.app.quote(self._quoted())
        said = wrap(f"“{quote[0]}”", c.width - 30, 2) if quote and quote[0] else []
        extra = len(lines) + (len(said) + 1 if said else 0) + 1
        rows = self._place(c.height - 4, extra)
        self._rows = rows
        ys = {i: y for y, i in rows}
        if self.at in ys:
            c.fill(0, ys[self.at] - 1, c.width, extra + 2, "white")
            self._band = ys[self.at] - 1, ys[self.at], ys[self.at] + extra
        self._wires(c, rows)
        for y, i in rows:
            self._row(c, y, i)
        y = ys.get(self.at, 0) + 1
        for n, parts in enumerate(lines):
            room = c.width - 26
            x = 22
            for text, *look in parts:
                x = c.put(x, y + n, clip(text, room - (x - 22)), *look)
        for n, line in enumerate(said):
            c.put(24, y + len(lines) + 1 + n, line, "text", "i")
        return None

    def _quoted(self) -> Relation | None:
        """The fact of the open write to quote: one in conflict, else the first."""
        facts = self.writes[self.at].facts
        return next((r for r in facts if data.rival(self.found, r)), facts[0] if facts else None)

    def _place(self, bottom: int, extra: int) -> list[tuple[int, int]]:
        """Give each write in view a row, keeping the open one in view and folding the rest into one line.

        @param bottom (int): the last row to use.
        @param extra (int): the rows the open write adds.
        @return (list[tuple[int, int]]): rows and write numbers, -1 for newer writes above and -2 for older ones.
        """
        size = len(self.writes)
        slots = max(1, (bottom - 4 - extra) // 2 + 1)
        if size <= slots:
            shown, above, below = list(range(size)), False, False
            self.top = 0
        else:
            room = max(1, slots - 3)
            self.top = max(0, min(self.top, self.at, size - room))
            if self.at >= self.top + room:
                self.top = self.at - room + 1
            above, below = self.top > 0, self.top + room < size - 1
            shown = list(range(self.top, min(size, self.top + room + (not above) + (not below))))
        order = ([-1] if above else []) + shown + ([-2] if below and shown[-1] < size - 2 else [])
        if below and shown[-1] < size - 1:
            order.append(size - 1)
        rows, y = [], 4
        for i in order:
            rows.append((y, i))
            y += 2 + (extra if i == self.at else 0)
        if self.app.joined and len(shown) == size:
            rows.append((y, -3))
        return [(y, i) for y, i in rows if y <= bottom]

    def _row(self, c: Canvas, y: int, i: int) -> None:
        """Draw one write, or the line that stands for folded ones.

        @param c (Canvas): the canvas.
        @param y (int): the row.
        @param i (int): the number of the write, or below 0 for folded ones.
        @return (None): nothing.
        """
        if i == -3:
            c.put(4, y, "○", "faint")
            c.put(14, y, f"{data.listed(self.app.joined)} connected to {self.app.home}", "muted")
            return None
        if i < 0:
            last = [i for _, i in self._rows if i < len(self.writes) - 1 or i == self.at]
            folded = self.writes[: self.top] if i == -1 else self.writes[max(last, default=0) + 1 : -1]
            held = sum(w.size for w in folded)
            c.put(4, y, "○", "faint")
            c.put(22, y, count(len(folded), "newer write" if i == -1 else "more write"), "muted")
            return self._size(c, y, held, "muted")
        write, here = self.writes[i], i == self.at
        c.put(4, y, "◇" if write.decisions else "◉" if here else "●")
        c.put(14, y, day(write.at, long=False), "ink" if here else "muted")
        wide = c.width >= 100
        source = clip(write.source, 30) if wide else ""
        room = c.width - 26 - (22 + cells(source) if wide else 0)
        x = c.put(22, y, clip(write.title, room), looks="b" * (here or bool(write.decisions)))
        more = f" and {write.size - 1:,} more" if write.size > 1 and not here and self._names_a_fact(write) else ""
        if x + cells(more) <= 22 + room:
            c.put(x, y, more, "muted")
        c.right(c.width - 22, y, source, "muted")
        if write.decisions and not write.size:
            if wide:
                c.right(c.width - 4, y, "decision", "muted")
            return None
        return self._size(c, y, write.size, "ink" if here else "muted")

    def _names_a_fact(self, write: Write) -> bool:
        return bool(write.facts) and write.title == clean(self.found.sentence(write.facts[0]))

    def _size(self, c: Canvas, y: int, size: int, fg: str) -> None:
        if c.width >= 100:
            c.right(c.width - 4, y, count(size, "fact"), fg)

    def _wires(self, c: Canvas, rows: list[tuple[int, int]]) -> None:
        """Draw the trunk, a branch from each replaced fact to what replaced it, and an open one for each conflict."""
        ys = {i: y for y, i in rows}
        c.wire([(4, rows[0][0]), (4, rows[-1][0])], "faint")
        home = self._home
        shown = [i for _, i in rows if i >= 0]

        def row(i: int) -> int:
            return ys[i] if i in ys else ys.get(-1 if i < shown[0] else -2, rows[-1][0])

        branches: list[tuple[bool, int, int, str]] = []
        for case in self.found.cases:
            for old in case.relations[1:]:
                a, b = home.get(case.relations[0].id), home.get(old.id)
                if a is not None and b is not None:
                    branches.append((self.at not in (a, b), a, b, "orange"))
        branches += [(True, a, b, "line") for a, b in self._moved]
        lanes: dict[int, list[tuple[int, int]]] = {10: [], 8: [], 6: []}
        for _, a, b, ink in sorted(dict.fromkeys(branches), key=lambda b: (b[3] != "orange", b[0], b[1], b[2])):
            top, low = sorted((row(a), row(b)))
            order = (10, 8, 6) if ink == "orange" else (6, 8)
            free = (x for x in order if all(low < t or top > u for t, u in lanes[x]))
            x = next(free, None) if top != low else None
            if x is None:
                continue
            lanes[x].append((top, low))
            path = [(4, low), (x, low), (x, top)]
            if ink == "orange":
                c.wire(path, ink, grown(self.share("lane"), len(trace(path))))
                if self.share("lane") >= 1:
                    c.put(x, top, "●", ink)
            else:
                c.wire([*path, (4, top)], ink)


class Connect(View):
    name, about = "connect", "connect an agent"

    def __init__(self, app: GraphApp) -> None:
        super().__init__(app)
        self.at = 0
        self.wrote: list[tuple[str, str, str, str]] = []
        self.agent = self.busy = ""
        self._top = 9

    def choose(self) -> None:
        self.wrote, self.agent, self.busy = [], "", ""

    def set_up(self, agent: str, rows: list[tuple[str, str, str, str]]) -> None:
        """Show what install wrote for an agent.

        @param agent (str): the agent.
        @param rows (list[tuple[str, str, str, str]]): what install wrote.
        @return (None): nothing.
        """
        self.agent, self.wrote, self.busy = agent, rows, ""
        self.begin("wrote", 0.17 * len(rows))

    @property
    def waiting(self) -> bool:
        return bool(self.wrote)

    def hints(self) -> Keys:
        """The keys of the view and what each does now.

        @return (Keys): each key and what it does.
        """
        back = [] if self.app.blank else [("esc", "back")]
        if self.waiting:
            return [("a", "connect another agent"), ("s", "sync a folder"), *back, ("q", "quit")]
        keys = [("↑↓", "pick an agent"), ("enter", "run the command"), ("c", "copy it")]
        return [*keys, ("s", "sync a folder"), *back, ("q", "quit")]

    def key(self, key: str) -> bool:
        """Act on a key.

        @param key (str): the key.
        @return (bool): whether the view used it.
        """
        if key == "s":
            self.app.ask_folder()
        elif key == "a" and self.waiting:
            self.choose()
        elif self.waiting or self.busy:
            return False
        elif key in ("up", "k", "down", "j"):
            self.at = step(self.at, -1 if key in ("up", "k") else 1, len(AGENTS))
        elif key == "enter":
            self.busy = AGENTS[self.at]
            self.app.install(self.busy)
        elif key == "c":
            self.app.copy(self.app.install_line(AGENTS[self.at]), "Copied the command for this graph")
        else:
            return False
        return True

    def click(self, x: int, y: int) -> None:
        """Pick what was clicked, or open it when it was picked.

        @param x (int): the column.
        @param y (int): the row.
        @return (None): nothing.
        """
        hit, odd = divmod(y - self._top, self._gap(self.app.size.height))
        if self.waiting or self.busy or odd or not 0 <= hit < len(AGENTS):
            return
        if hit == self.at:
            self.key("enter")
        self.at = hit

    def _gap(self, height: int) -> int:
        return 2 if height >= 32 else 1

    def draw(self, c: Canvas) -> None:
        """Draw the view.

        @param c (Canvas): the canvas.
        @return (None): nothing.
        """
        edge, left = c.width - 4, 8
        blank = self.app.blank
        c.put(_LEFT, 1, LOGO)
        c.put(_LEFT + 3, 1, "SelfGraph" + (f"  {self.app.where}" if self.app.where else ""), looks="b")
        held = f"{count(len(self.found.entities), 'entity')} and no facts" if self.found.entities else "nothing saved"
        c.put(_LEFT + 3, 2, f"{held} in {self.app.home} yet" if blank else "connect another agent", "muted")
        c.right(edge, 1, f"{self.agent} is set up" if self.waiting else "" if self.app.joined else "no agent connected")
        if self.waiting:
            c.right(edge, 2, "waiting for the first write" if blank else "", "muted")
            return self._draw_wrote(c, left)
        c.put(4, 6, "○", "faint")
        c.put(left, 6, "Connect an agent", looks="b")
        c.put(left, 7, "What it saves shows up here on its own.", "muted")
        gap = self._gap(c.height)
        self._top = 10 if gap == 2 else 9
        shown = len(AGENTS) if self.share("rows") >= 1 else round(self.share("rows") * len(AGENTS))
        for i, agent in enumerate(AGENTS[:shown]):
            y, here = self._top + i * gap, i == self.at
            if here:
                c.fill(left - 2, y, c.width - left - 1, 1, "white")
            c.put(left, y, agent, "ink" if here else "text", "b" * here)
            c.put(left + 14, y, f"selfgraph install {agent}", "ink" if here else "muted")
            said = "running it" if self.busy == agent else "enter runs it" if here else ""
            said = "set up" if agent in self.app.joined else said
            c.right(edge - 2, y, said, "ink" if here else "muted", "b" * here)
        y = self._top + len(AGENTS) * gap + 1
        if y + 1 < c.height - 4 and shown == len(AGENTS):
            c.put(left, y, "Have notes here already?")
            x = c.put(left, y + 1, "selfgraph sync docs")
            c.put(x + 2, y + 1, "reads a folder of text files into the graph", "muted")
        return None

    def _draw_wrote(self, c: Canvas, left: int) -> None:
        """Draw what install wrote for the agent, and what to do next."""
        dark = int(time.monotonic() / 0.5) % 2 and self.app.animation_level != "none"
        c.put(4, 6, "○" if dark else "◉", "faint" if dark else "ink")
        c.put(left, 6, f"Restart {self.agent} once in {self.app.home}", looks="b")
        c.put(left, 7, "Then work as usual. The first thing it saves lands here.", "muted")
        wide = min(max(cells(path) for _, _, path, _ in self.wrote), c.width - 50)
        for n, (_, verb, path, role) in enumerate(self.wrote[: max(1, round(self.share("wrote") * len(self.wrote)))]):
            c.put(left, 10 + n, verb, "muted")
            c.put(left + 11, 10 + n, clip(path, wide))
            c.put(left + 14 + wide, 10 + n, clip(role, c.width - left - 18 - wide), "muted")


class Ask(View):
    name, about = "ask", "a question, and the sentence behind every answer"
    tab = "Ask"

    def __init__(self, app: GraphApp) -> None:
        super().__init__(app)
        self.proof: data.Proof | None = None
        self.on = self._was = self.pick = 0
        self.busy = ""

    def opened(self) -> None:
        if self.proof is None and not self.busy:
            self.app.prompt("ask why", "", self.app.ask, leave=True)

    def show(self, proof: data.Proof) -> None:
        """Show a new answer and draw its lines one after another.

        @param proof (data.Proof): the answer.
        @return (None): nothing.
        """
        self.proof, self.on, self._was, self.busy = proof, 0, 0, ""
        for n, i in enumerate(reversed(range(len(proof.claims)))):
            self.begin(f"wire{i}", 0.38, 0.2 + n * 0.38)

    def hints(self) -> Keys:
        """The keys of the view and what each does now.

        @return (Keys): each key and what it does.
        """
        if self.proof is None:
            return [("enter", "ask"), ("tab", "pick a decision to ask about"), ("esc", "back")]
        return [
            ("tab", "next proof"),
            ("enter", "open the source"),
            ("/", "ask again"),
            ("c", "copy with sources"),
            ("t", "read another day"),
            ("esc", "back"),
        ]

    def key(self, key: str) -> bool:
        """Act on a key.

        @param key (str): the key.
        @return (bool): whether the view used it.
        """
        proof = self.proof
        decisions = [*self.found.decisions.values()][:8]
        if key == "slash":
            self.app.prompt("ask why", "", self.app.ask)
        elif key == "t":
            self.app.show("time")
        elif proof is None:
            if key == "tab" and decisions:
                self.pick = (self.pick + 1) % len(decisions)
                self.app.prompt("ask why", f"why {clean(decisions[self.pick - 1].title)}", self.app.ask)
                return True
            return False
        elif key in ("tab", "down", "shift+tab", "up") and proof.claims:
            self._was = self.on
            self.on = (self.on + (1 if key in ("tab", "down") else -1)) % len(proof.claims)
            self.begin("pulse", 0.45)
        elif key == "enter" and proof.claims:
            claim = proof.claims[self.on]
            self.app.open_source(claim.version, claim.source, claim.lines[claim.at[0]] if claim.lines else "")
        elif key == "c":
            self.app.copy(self._cited(), "Copied with its sources")
        else:
            return False
        return True

    def _cited(self) -> str:
        """The answer as text, a source to each claim."""
        proof = self.proof
        assert proof is not None
        said = [f"{claim.text} [{claim.source}]" if claim.source else claim.text for claim in proof.claims]
        return "\n".join([proof.question, "", *said, "", proof.context])

    def draw(self, c: Canvas) -> None:
        """Draw the view.

        @param c (Canvas): the canvas.
        @return (None): nothing.
        """
        proof, edge = self.proof, c.width - 4
        c.put(_LEFT, c.height - 5, "─" * (c.width - 6), "edge")
        c.put(_LEFT, c.height - 4, "›", looks="b")
        if not self.app.prompting:
            c.put(7, c.height - 4, "/ to ask why", "muted")
        when = f"as of {day(self.found.as_of)}" if self.found.as_of else "as of today"
        if proof is None or self.busy:
            header(
                c, self.busy or "Ask what the graph knows", "reading the graph" if self.busy else self.about, "", when
            )
            for i, d in enumerate([] if self.busy else [*self.found.decisions.values()][:8]):
                c.put(_LEFT, 5 + i * 2, "◇")
                c.put(_LEFT + 2, 5 + i * 2, clip(clean(d.title), c.width - 24))
                c.right(edge, 5 + i * 2, day(begins(d), long=False), "muted")
            return
        sources = len({claim.source for claim in proof.claims if claim.source})
        from_ = "1 decision" if proof.decision else count(len(proof.claims), "fact")
        sub = f"answered from {from_} and {count(sources, 'source')}"
        if not proof.claims:
            sub = "nothing in the graph answers this"
        elif proof.verdict != "answerable":
            sub += ", and it may not be the whole answer"
        header(c, proof.question, sub, "", when)
        y = 4
        if d := proof.decision:
            gone = d.status == "reversed"
            x = c.put(_LEFT, 4, clip(clean(d.title), c.width - 46), "muted" if gone else "ink", "s" if gone else "")
            c.put(x + 2, 4, clip(f"decided {day(begins(d))}{', reversed' if gone else ''}", edge - x), "muted")
            y = 6
        y = self._draw_claims(c, proof, y)
        notes: list[Part] = []
        if proof.decision and proof.decision.alternative_entities:
            names = data.listed([self.found.name(id) for id in proof.decision.alternative_entities])
            notes += [("passed over ", "muted"), (names, "ink"), ("     ", "muted")]
        if proof.decision and proof.decision.actor_entity:
            notes += [("decided by ", "muted"), (self.found.name(proof.decision.actor_entity), "ink"), ("     ", "ink")]
        if proof.missing:
            notes += [("the graph has nothing on ", "muted"), (data.listed(proof.missing), "ink")]
        if y < c.height - 6:
            c.rich(_LEFT, max(y, c.height - 8), *notes)

    def _draw_claims(self, c: Canvas, proof: data.Proof, y: int) -> int:
        """Draw the claims, the source passages under them, and a line from each claim to its sentence.

        @param c (Canvas): the canvas.
        @param proof (Proof): the answer.
        @param y (int): the first row.
        @return (int): the row after the last passage.
        """
        claims = proof.claims
        room = c.width - 14 - 3 * len(claims)
        ends: dict[int, tuple[int, int]] = {}
        below = y + len(claims) + (2 if c.height > 30 else 1)
        sources: dict[str, list[int]] = defaultdict(list)
        for i in reversed(range(len(claims))):
            if claims[i].source:
                sources[claims[i].source].append(i)
        for source, rows in sources.items():
            drawn = self._passage(c, below, room, rows, ends)
            if drawn is None:
                break
            held = self.found.versions.get(claims[rows[0]].version)
            x = c.put(_LEFT, drawn, clip(clean(source), room), looks="u")
            kind = held.metadata.get("type") if held else None
            bits = [clean(kind)] if isinstance(kind, str) else []
            bits += [day(held.event_time)] if held and held.event_time else []
            x = c.put(x + 2, drawn, ", ".join(bits), "muted")
            for i in rows:
                ends.setdefault(i, (x + 1, drawn))
            below = drawn + (3 if c.height > 30 else 2)
        paths = {}
        for i, claim in enumerate(claims):
            text = clip(claim.text, room)
            c.put(_LEFT, y + i, text, looks="b")
            if i in ends:
                x = c.width - 14 - 3 * i
                paths[i] = [(_LEFT + cells(text) + 1, y + i), (x, y + i), (x, ends[i][1]), ends[i]]
                c.wire(paths[i], "line", grown(self.share(f"wire{i}"), len(trace(paths[i]))))
            elif not claim.source:
                c.put(_LEFT + cells(text) + 1, y + i, "no source", "muted")
        pulse = self.share("pulse")
        for i, lit in ((self._was, False), (self.on, True)):
            if i in paths and self.share(f"wire{i}") >= 1:
                path = trace(paths[i])
                for n, (x, at) in enumerate(path):
                    cell = c.at(x, at)
                    if cell and (n / len(path) <= pulse) == lit:
                        cell.fg = "ink"
        return below

    def _passage(self, c: Canvas, y: int, room: int, rows: list[int], ends: dict[int, tuple[int, int]]) -> int | None:
        """Write the part of a source its claims rest on, with those sentences in bold and the picked one on white.

        @param c (Canvas): the canvas.
        @param y (int): the first row.
        @param room (int): the widest line.
        @param rows (list[int]): the claims this source backs.
        @param ends (dict[int, tuple[int, int]]): filled with where each claim's line ends.
        @return (int | None): the row for the source's name, or None when there is no room left.
        """
        assert self.proof is not None
        claims = self.proof.claims
        by_line: dict[int, list[int]] = defaultdict(list)
        for i in rows:
            if claims[i].lines:
                by_line[claims[i].at[0]].append(i)
        for at, backed in sorted(by_line.items()):
            lines = claims[backed[0]].lines
            before = lines[at - 1] if at and len(lines[at - 1]) < 60 and not lines[at - 1].endswith(":") else ""
            after = lines[at + 1] if at + 1 < len(lines) and len(lines[at]) < 60 else ""
            tokens = [(w, "") for w in before.split()] + [(w, "b") for w in lines[at].split()]
            tokens += [(w, "") for w in after.split()[:14]]
            x, first = _LEFT, y
            for word, looks in tokens:
                if x > _LEFT and x + cells(word) > room:
                    x, y = _LEFT, y + 1
                if y > c.height - 8 or y - first > 2:
                    break
                ground = "white" if looks and self.on in backed else ""
                text = clip(word, room - x)
                for i in backed:
                    if looks or ends.get(i, (0, 0))[1] == y:
                        ends[i] = (x + cells(text) + 1, y)
                x = c.put(x, y, text + " ", looks=looks, bg=ground)
            y += 1
        return y if y <= c.height - 7 else None


class Lines(View):
    name, about = "map", "how things connect, one kind of fact at a time"
    tab = "Map"

    def __init__(self, app: GraphApp) -> None:
        super().__init__(app)
        self.map: data.Map | None = None
        self.types: list[str] = []
        self.type = 0
        self.trip = 0
        self.at = ""
        self.ends: list[str] = []
        self._spots: dict[str, tuple[int, int]] = {}

    def loaded(self) -> None:
        """Find the relation types again and draw the map."""
        self.types = data.map_types(self.found)
        self._draw_up()

    def _draw_up(self) -> None:
        """Lay out the map of the picked relation type."""
        self.type = self.type % len(self.types) if self.types else 0
        most = max(3, (self.app.size.height - self.app.top - 15) // 3 + 1)
        self.map = data.layout(self.found, self.types[self.type], most) if self.types else None
        if self.map and self.at not in self.map.stations:
            self.at, self.ends = "", []
        self.trip = min(self.trip, len(self.map.trips) - 1) if self.map and self.map.trips else 0

    def opened(self) -> None:
        self.begin("ride", 0.8, 0.3)

    def hints(self) -> Keys:
        """The keys of the view and what each does now.

        @return (Keys): each key and what it does.
        """
        more = [("n", "what moved next")] if self.map and self.map.trips else []
        return [
            ("←→", "choose"),
            ("enter", "explore from here"),
            ("tab", "next kind of fact"),
            ("p", "path between two"),
            *more,
            ("esc", "back"),
        ]

    def key(self, key: str) -> bool:
        """Act on a key.

        @param key (str): the key.
        @return (bool): whether the view used it.
        """
        if self.map is None or not self.map.stations:
            return False
        stations = self.map.stations
        order = sorted(stations, key=lambda id: stations[id])
        if key in ("left", "right", "up", "down", "h", "l"):
            by = 1 if key in ("right", "down", "l") else -1
            self.at = order[(order.index(self.at) + by) % len(order)] if self.at else order[0]
        elif key == "n" and self.map.trips:
            self.trip = (self.trip + 1) % len(self.map.trips)
            self.at, self.ends = "", []
            self.begin("ride", 0.8, 0.2)
        elif key == "enter" and self.at:
            self.app.walk(self.at)
        elif key == "p" and self.at:
            self.ends = [*self.ends, self.at] if len(self.ends) == 1 else [self.at]
            self.begin("ride", 0.8)
        elif key in ("tab", "shift+tab"):
            self.type += 1 if key == "tab" else -1
            self._draw_up()
            self.begin("ride", 0.8, 0.2)
        else:
            return False
        return True

    def click(self, x: int, y: int) -> None:
        """Pick what was clicked, or open it when it was picked.

        @param x (int): the column.
        @param y (int): the row.
        @return (None): nothing.
        """
        near = min(
            self._spots, key=lambda id: abs(self._spots[id][0] - x) + 3 * abs(self._spots[id][1] - y), default=""
        )
        if near and near == self.at:
            self.key("enter")
        self.at = near

    def _lit(self) -> tuple[list[list[str]], str, list[Part], str, str]:
        """What to light: the ways to color, their color, the sentence below, and the heading on the right."""
        found, map_ = self.found, self.map
        assert map_ is not None
        if len(self.ends) == 2:
            way = data.route(map_.lines, *self.ends)
            a, b = (found.name(id) for id in self.ends)
            says: list[Part] = [(count(len(way) - 1, "stop"), "ink", "b"), (f"  shortest way from {a} to {b}", "muted")]
            return [way], "systems", says if way else [(f"No line joins {a} and {b}", "ink")], "", ""
        if self.at or not map_.trips:
            near = [line for line in map_.lines if self.at in line]
            to = [found.name(b) for a, b in near if a == self.at]
            by = [found.name(a) for a, b in near if b == self.at]
            verb = words(map_.type)
            says = [(found.name(self.at), "ink", "b")] if self.at else [("←→ chooses one", "muted")]
            says += [(f" {verb} ", "muted"), (data.listed(to), "ink")] if to else []
            says += [(". From: " if to else "  from ", "muted"), (data.listed(by), "ink")] if by else []
            mark = f"from {found.name(self.ends[0])}, p again on another" if self.ends else ""
            return [list(line) for line in near], "ink", says, mark, ""
        trip = map_.trips[self.trip]
        ways = [data.route(map_.lines, trip.stops[0], stop) for stop in trip.stops[1:]]
        rows = [r for r in found.live if r.from_entity == trip.id]
        when = max((begins(r) for r in rows), default=None)
        title = found.name(trip.id) + (f", {day(when)}" if when else "")
        ink = kind_ink(found.kind(trip.id))
        name = found.name(trip.id)
        says = [(name, ink, "b"), (trip.says.removeprefix(name), "ink")]
        return ways or [[trip.stops[0]]], ink, says, title, f"{self.trip + 1} of {len(map_.trips)}, what it touched"

    def draw(self, c: Canvas) -> None:
        """Draw the view.

        @param c (Canvas): the canvas.
        @return (None): nothing.
        """
        map_ = self.map
        if map_ is None or not map_.stations:
            header(c, "No lines yet", "this needs a kind of fact that joins things in a chain")
            return
        ways, ink, says, right, under = self._lit()
        sub = f"{count(len(map_.stations), 'name')}, {count(len(map_.lines), 'fact')}"
        sub += f", and {map_.left} quieter ones left out" if map_.left else ""
        header(c, f"What {words(map_.type)} what", sub, right, under, ink)
        spots = self._spots = self._place(c)
        for a, b in map_.lines:
            c.wire(self._track(spots[a], spots[b]), "line")
        lit = set()
        for way in ways:
            points = [p for a, b in pairwise(way) for p in self._leg(spots, a, b)]
            if points:
                done = self.share("ride")
                c.wire(points, ink, grown(done, len(trace(points))), over=True)
                lit |= set(way) if done >= 1 else set(way[:1])
        lit |= {w for way in ways for w in way[:1]}
        for id, (x, y) in spots.items():
            here = id == self.at
            on_ = id in lit
            c.put(x, y, "■" if on_ or here else "□", ink if on_ else "ink")
            name = self.found.name(id)
            room = max(8, c.width - x - 3)
            if here:
                c.fill(x + 1, y + 1, min(cells(name), room) + 2, 1, "white")
            c.put(x + 2, y + 1, clip(name, room), looks="b")
            c.put(x + 2, y + 2, clip(map_.under.get(id, ""), room), "muted")
        x = _LEFT
        for text, *look in says:
            x = c.put(x, c.height - 5, clip(text, c.width - 4 - x), *look)

    def _place(self, c: Canvas) -> dict[str, tuple[int, int]]:
        """Give every station a row of its own, so no line runs through another's name."""
        assert self.map is not None
        stations = self.map.stations
        columns = max(x for x, _ in stations.values())
        gap = (c.width - 6 - 19) // max(1, columns)
        top, low = 5, c.height - 10
        order = sorted(stations, key=lambda id: (stations[id][1], stations[id][0], id))
        every = (low - top) / max(1, len(order) - 1)
        spots = {}
        for n, id in enumerate(order):
            spots[id] = (6 + self.map.stations[id][0] * gap, top + round(n * every))
        return spots

    @staticmethod
    def _track(a: tuple[int, int], b: tuple[int, int]) -> list[tuple[int, int]]:
        """The corners from one station to the next, turning just before the one it reaches."""
        (x0, y0), (x1, y1) = a, b
        turn = x1 - 5 if x1 > x0 else x1 + 5
        return [a, (turn, y0), (turn, y1), b]

    def _leg(self, spots: dict[str, tuple[int, int]], a: str, b: str) -> list[tuple[int, int]]:
        """The corners of the line between two stations.

        @param spots (dict[str, tuple[int, int]]): where each station is.
        @param a (str): the first station.
        @param b (str): the second station.
        @return (list[tuple[int, int]]): the corners.
        """
        assert self.map is not None
        if (a, b) in self.map.lines:
            return self._track(spots[a], spots[b])
        return self._track(spots[b], spots[a])[::-1]


class Wall(View):
    name, about = "facts", "everything that is true now"
    tab = "Facts"
    _SORTS = ("age", "name", "source")

    def __init__(self, app: GraphApp) -> None:
        super().__init__(app)
        self.sort = self.at = self.top = 0
        self.wanted = ""
        self.order: list[Relation] = []
        self.groups: list[tuple[str, list[Relation]]] = []
        self._cells: list[tuple[int, int, int]] = []
        self._disputed: set[str] = set()
        self._named: dict[str, str] = {}

    def loaded(self) -> None:
        """Sort the facts again, staying on the one that was picked."""
        here = self.order[self.at].id if self.order else ""
        found = self.found
        self._disputed = set(found.torn)
        by_type: dict[str, list[Relation]] = defaultdict(list)
        for r in found.live:
            by_type[r.type].append(r)
        keys: tuple[Callable[[Relation], Any], ...] = (
            begins,
            lambda r: (found.name(r.from_entity), begins(r)),
            lambda r: (found.source(r.id), begins(r)),
        )
        ranked = sorted(by_type.items(), key=lambda item: (-len(item[1]), item[0]))
        self.groups = [(words(type), sorted(rows, key=keys[self.sort])) for type, rows in ranked]
        self.order = [r for _, rows in self.groups for r in rows]
        half = (_FACT - 7) // 2
        self._named = {
            r.id: f"{short(found.name(r.from_entity), half)} → {short(found.name(r.to_entity), half)}"
            for r in self.order
        }
        start = next((i for i, r in enumerate(self.order) if r.id in self._disputed), 0)
        self.at = next((i for i, r in enumerate(self.order) if r.id == here), start)

    def opened(self) -> None:
        self.begin("fill", 0.9)

    def hints(self) -> Keys:
        """The keys of the view and what each does now.

        @return (Keys): each key and what it does.
        """
        act = "fix this conflict" if self.order and self.order[self.at].id in self._disputed else "explore from here"
        sorts = f"sort by {self._SORTS[(self.sort + 1) % 3]}"
        return [
            ("↑↓←→", "choose"),
            ("enter", act),
            ("/", "search"),
            ("tab", sorts),
            ("o", "open the source"),
            ("esc", "back"),
        ]

    def _light(self, text: str) -> None:
        """Light the facts that match a text, and pick the next of them.

        @param text (str): the text.
        @return (None): nothing.
        """
        self.wanted = text.casefold().strip()
        if hit := [i for i, r in enumerate(self.order) if self._matches(r)]:
            self.at = min(hit, key=lambda i: (i < self.at, i))

    def _matches(self, r: Relation) -> bool:
        return self.wanted in f"{self.found.sentence(r)} {self.found.source(r.id)}".casefold()

    def key(self, key: str) -> bool:
        """Act on a key.

        @param key (str): the key.
        @return (bool): whether the view used it.
        """
        if not self.order:
            return False
        across = self._across(self.app.size.width)
        moves = {"left": -1, "h": -1, "right": 1, "l": 1, "home": -(10**9), "end": 10**9}
        if key in moves:
            self.at = step(self.at, moves[key], len(self.order))
        elif key in ("up", "down", "k", "j", "pageup", "pagedown"):
            self._vertical(across, {"up": -1, "k": -1, "pageup": -10, "pagedown": 10}.get(key, 1))
        elif key == "enter":
            r = self.order[self.at]
            pair = data.rival(self.found, r)
            if pair:
                self.app.settle_case(pair[0])
            else:
                self.app.walk(r.from_entity, r.to_entity)
        elif key == "tab":
            self.sort = (self.sort + 1) % 3
            self.loaded()
        elif key == "slash":
            self.app.prompt("facts that say", self.wanted, self._light, live=self._light)
        elif key == "o":
            self.app.open_fact(self.order[self.at])
        else:
            return False
        return True

    def click(self, x: int, y: int) -> None:
        """Pick what was clicked, or open it when it was picked.

        @param x (int): the column.
        @param y (int): the row.
        @return (None): nothing.
        """
        hit = next((i for cx, cy, i in self._cells if cy == y and cx <= x < cx + _FACT - 1), None)
        if hit is not None and hit == self.at:
            self.key("enter")
        elif hit is not None:
            self.at = hit

    @staticmethod
    def _across(width: int) -> int:
        return max(1, (width - 15) // _FACT)

    def _grid(self, across: int) -> Iterator[tuple[int, int, int]]:
        """Every fact's row and column on an endless wall, with its number."""
        y = i = 0
        for _, rows in self.groups:
            for n in range(len(rows)):
                yield y + n // across, n % across, i + n
            i += len(rows)
            y += (len(rows) - 1) // across + 2

    def _vertical(self, across: int, by: int) -> None:
        """Move up or down the wall, keeping the column.

        @param across (int): the facts in a row.
        @param by (int): the rows to move.
        @return (None): nothing.
        """
        spots = list(self._grid(across))
        y, x, _ = next(spot for spot in spots if spot[2] == self.at)
        ahead = [spot for spot in spots if (spot[0] - y) * by > 0]
        if ahead:
            row = min(ahead, key=lambda s: (abs(s[0] - y - by), abs(s[1] - x)))
            self.at = row[2]

    def draw(self, c: Canvas) -> None:
        """Draw the view.

        @param c (Canvas): the canvas.
        @return (None): nothing.
        """
        found, order = self.found, self.order
        torn = len(self._disputed)
        when = f"true on {day(found.as_of)}, " if found.as_of else ""
        right = f"{count(torn, 'fact')} disagree" if torn else ""
        header(
            c,
            count(len(order), "fact"),
            when + self.about,
            right,
            count(len(found.cases), "conflict") if torn else "",
            "hot",
        )
        if not order:
            return
        across, low = self._across(c.width), c.height - 7
        spots = list(self._grid(across))
        y = spots[self.at][0]
        room = low - 4
        self.top = max(0, min(self.top, max(0, spots[-1][0] - room)))
        self.top = y if y < self.top else y - room if y > self.top + room else self.top
        first, last = min(map(begins, order)), max(map(begins, order))
        reach = max(1.0, (last - first).total_seconds())
        filled = first + timedelta(seconds=reach * self.share("fill"))
        starts, i = {}, 0
        for label, rows in self.groups:
            starts[i] = label
            i += len(rows)
        self._cells = []
        light, ink = c.palette["track"], c.palette["ink"]
        for row, column, i in spots:
            y = 4 + row - self.top
            if not 4 <= y <= low:
                continue
            if i in starts:
                c.put(_LEFT, y, short(starts[i], 11), "muted")
            r = order[i]
            if begins(r) > filled:
                continue
            x = 15 + column * _FACT
            age = ((begins(r) - first).total_seconds() / reach) ** 0.75
            dim = bool(self.wanted) and not self._matches(r)
            torn_ = r.id in self._disputed
            square = "track" if dim else "orange" if torn_ else mix(light, ink, age)
            name = "track" if dim else "hot" if torn_ else mix(c.palette["muted"], ink, age)
            text = self._named[r.id]
            if i == self.at:
                c.fill(x - 1, y, cells(text) + 4, 1, "white")
            c.put(x, y, "▪", square)
            c.put(x + 2, y, text, name, "b" if i == self.at else "")
            self._cells.append((x, y, i))
        self._caption(c, order[self.at])

    def _caption(self, c: Canvas, r: Relation) -> None:
        """Write the picked fact, its dates, and its source.

        @param c (Canvas): the canvas.
        @param r (Relation): the fact.
        @return (None): nothing.
        """
        found, y = self.found, c.height - 5
        source = found.source(r.id)
        tail = f" since {day(begins(r))}" + (f", {source}" if source else ", with no source")
        x = c.put(_LEFT, y, found.name(r.from_entity), looks="b")
        x = c.put(x, y, f" {words(r.type)} ", "muted")
        x = c.put(x, y, found.name(r.to_entity), looks="b")
        c.put(x, y, clip(tail, c.width - 4 - x), "muted")
        if pair := data.rival(found, r):
            said = data.also(found, *pair)
            x = c.put(_LEFT, y + 1, f"{said[:1].upper()}{said[1:]}.", "hot")
            c.put(x, y + 1, " One of them may be out of date.", "muted")


class Time(View):
    name, about = "time", "how long each fact was true"
    tab = "Timeline"

    def __init__(self, app: GraphApp) -> None:
        super().__init__(app)
        self.slots: list[Slot] = []
        self.at = self.top = 0
        self.cur: date | None = None
        self._first = self._last = datetime.now(timezone.utc).date()

    def loaded(self) -> None:
        """Work out the lanes and the days they span."""
        self.cur = self.app.as_of
        self.slots = data.slots(self.found)
        days = [d for slot in self.slots for _, a, b, _ in slot.spans for d in (a, b) if d]
        if days:
            self._first = min(days)
            reach = max(7, (max(days) - self._first).days)
            self._last = max(days) + timedelta(days=max(2, reach // 12))
        self.at = step(self.at, 0, max(1, len(self.slots)))

    def hints(self) -> Keys:
        """The keys of the view and what each does now.

        @return (Keys): each key and what it does.
        """
        case = self.slots and self.slots[self.at].case
        settle = [("f", "fix this conflict")] if case else []
        return [
            ("←→", "change the day"),
            ("↑↓", "choose"),
            *settle,
            ("enter", "open the source"),
            ("shift ←→", "next change"),
            ("0", "today"),
        ]

    def _changes(self) -> list[date]:
        return sorted({d for slot in self.slots for _, a, b, _ in slot.spans for d in (a, b) if d})

    def key(self, key: str) -> bool:
        """Act on a key.

        @param key (str): the key.
        @return (bool): whether the view used it.
        """
        if not self.slots:
            return False
        now = self.cur or self._last
        width = max(10, self.app.size.width - 39)
        jump = max(1, round((self._last - self._first).days / width))
        stops = self._changes()
        if key in ("left", "h"):
            self._go(now - timedelta(days=jump))
        elif key in ("right", "l"):
            self._go(now + timedelta(days=jump))
        elif key in ("shift+left", "H"):
            self._go(max((d for d in stops if d < now), default=self._first))
        elif key in ("shift+right", "L"):
            self._go(min((d for d in stops if d > now), default=self._last))
        elif key in ("up", "k", "down", "j"):
            self.at = step(self.at, 1 if key in ("down", "j") else -1, len(self.slots))
        elif key == "0":
            self._go(self._last)
        elif key == "enter":
            slot = self.slots[self.at]
            held = [r for _, a, b, r in slot.spans if r and a <= now and (b is None or b > now)]
            r = held[-1] if held else slot.spans[-1][3]
            if r:
                self.app.open_fact(r)
        elif key == "f" and (case := self.slots[self.at].case):
            self.app.settle_case(case)
        else:
            return False
        return True

    def _go(self, to: date) -> None:
        """Read the graph as of another day.

        @param to (date): the day.
        @return (None): nothing.
        """
        self.cur = None if to >= self._last else max(self._first, to)
        self.app.read_day(self.cur, here=True)

    def click(self, x: int, y: int) -> None:
        """Pick what was clicked, or open it when it was picked.

        @param x (int): the column.
        @param y (int): the row.
        @return (None): nothing.
        """
        x0, x1 = self._edges(self.app.size.width)
        if x >= x0:
            self._go(self._first + timedelta(days=round((x - x0) / (x1 - x0) * (self._last - self._first).days)))

    @staticmethod
    def _edges(width: int) -> tuple[int, int]:
        return (36 if width >= 100 else 24), width - 3

    def draw(self, c: Canvas) -> None:
        """Draw the view.

        @param c (Canvas): the canvas.
        @return (None): nothing.
        """
        now = self.cur or self._last
        torn = sum(slot.case is not None for slot in self.slots)
        right = f"{count(torn, 'conflict')} to fix" if torn else ""
        header(
            c,
            day(self.cur) if self.cur else "Today",
            self.about,
            right,
            "more facts than a place holds" if torn else "",
            "hot",
        )
        if not self.slots:
            return
        x0, x1 = self._edges(c.width)
        days = max(1, (self._last - self._first).days)

        def at(d: date) -> int:
            return x0 + round((d - self._first).days / days * (x1 - x0))

        cursor = min(at(now), x1 - 1)
        label = f" {day(self.cur, long=False)} " if self.cur else " today "
        flag = max(0, min(cursor - len(label) // 2, c.width - 1 - len(label)))
        self._months(c, at, x1, flag, len(label))
        c.put(flag, 4, label, looks="b", bg="white")
        heights = [len(s.spans) + (c.height > 30 or len(s.spans) > 1) for s in self.slots]
        low = c.height - 4
        self.top = min(self.top, self.at)
        while sum(heights[self.top : self.at + 1]) > low - 5:
            self.top += 1
        y = 6
        for i in range(self.top, len(self.slots)):
            slot = self.slots[i]
            if y + len(slot.spans) - 1 >= low:
                break
            name = clip(slot.label, x0 - 5)
            if i == self.at:
                c.fill(_LEFT - 1, y, cells(name) + 2, 1, "white")
            c.put(_LEFT, y, name, looks="b" if i == self.at else "")
            self._spans(c, slot, y, at, now, x1)
            y += heights[i]
        for row in range(5, min(y, low)):
            cell = c.at(cursor, row)
            if cell and cell.char == " ":
                near = [c.at(cursor + d, row) for d in (-1, 1)]
                if not all(n and n.char.isalnum() for n in near):
                    c.put(cursor, row, "│", "faint")
            elif cell and cell.char == "─":
                cell.char = "┼"

    def _spans(self, c: Canvas, slot: Slot, y: int, at: Callable[[date], int], now: date, x1: int) -> None:
        """Draw how long each value of one lane held.

        @param c (Canvas): the canvas.
        @param slot (Slot): the lane.
        @param y (int): the row.
        @param at (Callable[[date], int]): gives the column of a day.
        @param now (date): the day that is read.
        @param x1 (int): the last column.
        @return (None): nothing.
        """
        clash = on(begins(slot.case.relations[0])) if slot.case else None
        for n, (name, a, b, r) in enumerate(slot.spans):
            held = a <= now and (b is None or b > now)
            newest = bool(slot.case and r and r.id == slot.case.relations[0].id)
            live = clash is not None and b is None
            line, fg = ("orange", "hot") if newest else ("ink", "ink") if held else ("track", "muted")
            hot = at(clash) if live and clash else None
            span(c, at(a), at(b) if b else x1, y + n, name, line=line, fg=fg, looks="b" * held, ended=b, hot_from=hot)

    def _months(self, c: Canvas, at: Callable[[date], int], x1: int, flag: int, size: int) -> None:
        """Write the months, and the flag of the day that is read.

        @param c (Canvas): the canvas.
        @param at (Callable[[date], int]): gives the column of a day.
        @param x1 (int): the last column.
        @param flag (int): the column of the day that is read.
        @param size (int): the last row of the lanes.
        @return (None): nothing.
        """
        month, free = self._first.replace(day=1), 0
        while month < self._last:
            x = at(max(month, self._first))
            text = f"{month:%b}" if month.month != 1 or month.year == self._first.year else f"{month:%Y}"
            if x >= free and x + len(text) < x1 and (x + len(text) < flag or x > flag + size):
                c.put(x, 4, text, "muted")
                free = x + len(text) + 2
            month = (month + timedelta(days=32)).replace(day=1)


class Replay(View):
    name, about = "replay", "the graph being written, one row at a time"
    tab = "Replay"

    def __init__(self, app: GraphApp) -> None:
        super().__init__(app)
        self.at = 0
        self.playing = False
        self.hidden: set[str] = set()
        self.column = 0
        self.added: list[str] = []
        self._next = 0.0
        self._rows: list[date] = []
        self._size = 7
        self._events: dict[str, dict[int, list[tuple[str, str, str]]]] = {}
        self._channels: list[str] = []

    def loaded(self) -> None:
        """Work out the rows, one to a day, a week, or a month, and what happened in each."""
        facts = [r for r in self.found.relations if r.from_entity in self.found.entities]
        if not facts:
            self._rows = []
            return
        days = [on(begins(r)) for r in facts]
        first, last = min(days), max(days)
        reach = (last - first).days
        self._size = 1 if reach <= 60 else 7 if reach <= 1100 else 28
        first -= timedelta(days=first.weekday() if self._size > 1 else 0)
        self._rows = [first + timedelta(days=n * self._size) for n in range((last - first).days // self._size + 1)]
        self.at = step(self.at, 0, len(self._rows))
        busy = Counter(end for r in facts for end in (r.from_entity, r.to_entity))
        self._channels = [*self.added, *(id for id, _ in busy.most_common(12) if id not in self.added)]
        self._events = {}
        for r in facts:
            row = (on(begins(r)) - first).days // self._size
            for id, other, out in ((r.from_entity, r.to_entity, True), (r.to_entity, r.from_entity, False)):
                name, verb = self.found.name(other), words(r.type)
                self._events.setdefault(id, {}).setdefault(row, []).append((name, verb, "out" if out else "in"))

    def opened(self) -> None:
        """Play from the start."""
        self.at, self.playing = 0, self.app.animation_level != "none"
        if not self.playing:
            self.at = max(0, len(self._rows) - 1)
        self._next = time.monotonic() + 0.5

    @property
    def moving(self) -> bool:
        return self.playing

    def tick(self) -> None:
        if self.playing and time.monotonic() >= self._next:
            self.at += 1
            if self.at >= len(self._rows) - 1:
                self.at, self.playing = max(0, len(self._rows) - 1), False
            busy = any(self.at in self._events.get(id, {}) for id in self._shown())
            self._next = time.monotonic() + (0.4 if busy else 0.18)

    def _shown(self) -> list[str]:
        return self._channels[: max(1, min(6, (self.app.size.width - 13) // 17))]

    def _column(self) -> str:
        """The entity of the chosen column. @return (str): its id, or "" without one."""
        shown = self._shown()
        return shown[step(self.column, 0, len(shown))] if shown else ""

    def hints(self) -> Keys:
        return [
            ("space", "pause" if self.playing else "play"),
            ("↑↓", "step"),
            ("enter", "open this row"),
            ("←→", "choose a column"),
            ("-", "show the column" if self._column() in self.hidden else "hide the column"),
            ("a", "add a column"),
            ("esc", "back"),
        ]

    def key(self, key: str) -> bool:
        """Act on a key.

        @param key (str): the key.
        @return (bool): whether the view used it.
        """
        if not self._rows:
            return False
        if key == "space":
            if not self.playing and self.at == len(self._rows) - 1:
                self.at = 0
            self.playing = not self.playing
        elif key in ("up", "down", "k", "j", "home", "end"):
            by = {"up": -1, "k": -1, "home": -(10**9), "end": 10**9}.get(key, 1)
            self.at, self.playing = step(self.at, by, len(self._rows)), False
        elif key in ("left", "right"):
            self.column = step(self.column, 1 if key == "right" else -1, len(self._shown()))
        elif key == "minus":
            self.hidden ^= {self._column()}
        elif key == "a":
            self.app.pick_entity(self._add)
        elif key == "enter":
            self.app.open_write(self._rows[self.at] + timedelta(days=self._size - 1))
        else:
            return False
        return True

    def _add(self, id: str) -> None:
        """Put an entity in the first column.

        @param id (str): its id.
        @return (None): nothing.
        """
        self.added = [id, *(x for x in self.added if x != id)][:6]
        self.loaded()

    def draw(self, c: Canvas) -> None:
        """Draw the view.

        @param c (Canvas): the canvas.
        @return (None): nothing.
        """
        if not self._rows:
            header(c, "Nothing to play yet", self.about)
            return
        unit = {1: "day", 7: "week", 28: "month"}[self._size]
        now = self._rows[self.at]
        title = day(now) if unit == "day" else f"{'Week' if unit == 'week' else 'Four weeks'} of {day(now)}"
        state = "▶ playing" if self.playing else "paused"
        sub = f"{count(len(self._rows), unit)} of writes, one row a {unit}"
        header(c, title, sub, state, f"{unit} {self.at + 1} of {len(self._rows)}")
        room = c.height - 12
        top = max(0, min(self.at - room * 2 // 5, len(self._rows) - room))
        c.fill(0, 8 + self.at - top, c.width, 1, "white")
        for w in range(top, min(len(self._rows), top + room)):
            here = w == self.at
            c.put(_LEFT, 8 + w - top, day(self._rows[w], long=False), "ink" if here else "muted", "b" if here else "")
        shown = self._shown()
        wide = (c.width - 16) // max(1, len(shown))
        for n, id in enumerate(shown):
            x = 13 + n * wide
            off = id in self.hidden
            if id == self._column():
                c.fill(x - 1, 4, cells(clip(self.found.name(id), wide - 2)) + 2, 1, "white")
            c.put(x, 4, clip(self.found.name(id), wide - 2), "track" if off else "ink", "b")
            if off:
                continue
            rows = self._events.get(id, {})
            held = sum(len(items) for w, items in rows.items() if w <= self.at)
            total = max(sum(map(len, self._events.get(other, {}).values())) for other in shown)
            lit = "ink" if self.at in rows else "faint"
            c.meter(x, 5, min(11, wide - 5), held / max(1, total), lit)
            c.put(x + min(11, wide - 5) + 1, 5, f"{held}", "ink" if self.at in rows else "muted")
            for w in range(top, min(len(self._rows), top + room)):
                if items := rows.get(w):
                    self._event(c, x, 8 + w - top, wide - 1, items, w)

    def _event(self, c: Canvas, x: int, y: int, room: int, items: list[tuple[str, str, str]], row: int) -> None:
        """Write one row of a column: what it did, or who did it, and how many more."""
        name, verb, way = items[0]
        more = f" +{len(items) - 1}" if len(items) > 1 else ""
        here, passed = row == self.at, row <= self.at
        ink, looks = "ink" if passed else "muted", "b" if here else ""
        left = room - len(more)
        verb = verb.split()[0] if cells(name) + cells(verb) + 1 > left else verb
        said = short(name, left - cells(verb) - 1)
        if said.endswith("…"):
            verb, said = "", short(name, left)
        at = c.put(x, y, f"{verb} " if verb else "", "muted") if way == "out" else x
        at = c.put(at, y, said, ink, looks)
        at = c.put(at, y, f" {verb}" if verb else "", "muted") if way == "in" else at
        c.put(at, y, more, "muted")


class Settle(View):
    name, about = "settle", "facts that disagree, one at a time"
    tab = "Conflicts"

    def __init__(self, app: GraphApp) -> None:
        super().__init__(app)
        self.at = self.row = self.total = 0
        self.picks: list[str] = []
        self.here = ""
        self.sure = False
        self.shown: tuple[str, str, str] | None = None
        self.done: tuple[Case, list[Relation]] | None = None
        self.aside: set[tuple[str, ...]] = set()
        self._problems: list[tuple[str, str]] = []

    @property
    def cases(self) -> list[Case]:
        return [case for case in self.found.cases if case.key not in self.aside]

    def loaded(self) -> None:
        """Find the conflicts again, leaving out those put aside."""
        self.total, before, here = max(self.total, len(self.cases)), (self.shown, self.picks), self.here
        self._turn(next((i for i, c in enumerate(self.cases) if c.place == self.shown), self.at))
        left = [r.id for r in self.cases[self.at].relations] if self.cases else []
        if before[0] == self.shown and before[1] and set(before[1]) <= set(left):
            self.picks, self.here = before[1], here if here in left else before[1][-1]
        self._problems = [(id, text) for _, _, rows in data.cleanup(self.found) for id, text in rows]

    def _turn(self, at: int) -> None:
        """Move to a conflict with its newest facts picked and nothing confirmed.

        @param at (int): its number.
        @return (None): nothing.
        """
        self.at, self.sure = step(at, 0, max(1, len(self.cases))), False
        case = self.cases[self.at] if self.cases else None
        self.shown = case.place if case else None
        self.picks = [r.id for r in reversed(case.relations[: case.allowed])] if case else []
        self.here = self.picks[-1] if self.picks else ""

    def _pick(self, case: Case) -> int:
        """Where in a conflict the chosen fact is."""
        return next((i for i, r in enumerate(case.relations) if r.id == self.here), 0)

    def _kept(self, case: Case) -> list[Relation]:
        return self.done[1] if self.done else [r for r in case.relations if r.id in self.picks]

    def open(self, case: Case) -> None:
        """Show one conflict.

        @param case (Case): the conflict.
        @return (None): nothing.
        """
        self.aside.discard(case.key)
        self.done = None
        self._turn(self.cases.index(case))

    def _case(self) -> Case | None:
        return self.done[0] if self.done else self.cases[self.at] if self.cases else None

    def hints(self) -> Keys:
        """The keys of the view and what each does now.

        @return (Keys): each key and what it does.
        """
        case = self._case()
        if self.done:
            left = len(self.cases)
            return [("enter", f"next conflict, {left} left" if left else "see what else needs a look"), ("esc", "back")]
        if case is None:
            return [("↑↓", "choose"), ("enter", "open it"), ("esc", "back")] if self._problems else [("esc", "back")]
        several = [("space", "keep this one too")] if case.allowed > 1 else []
        later = [("tab", "next conflict")] if len(self.cases) > 1 else []
        both = [] if case.limited else [("b", "both are true")]
        return [
            ("↑↓", "choose"),
            *several,
            ("enter", "delete the other for good" if self.sure else "keep it" if case.allowed == 1 else "keep these"),
            *both,
            *later,
            ("o", "open the source"),
            ("esc", "back"),
        ]

    def key(self, key: str) -> bool:
        """Act on a key.

        @param key (str): the key.
        @return (bool): whether the view used it.
        """
        case = self._case()
        if self.done:
            if key == "enter":
                self.done = None
                self._turn(self.at)
                return True
            return False
        if case is None:
            if key in ("up", "down", "k", "j"):
                self.row = step(self.row, 1 if key in ("down", "j") else -1, max(1, len(self._problems)))
            elif key == "enter" and self._problems:
                self.app.walk(self._problems[step(self.row, 0, len(self._problems))][0])
            else:
                return False
            return True
        size = len(case.relations)
        if key in ("up", "down", "k", "j"):
            self._choose(case, step(self._pick(case), 1 if key in ("down", "j") else -1, size), case.allowed == 1)
        elif key == "space" and case.allowed > 1:
            self._choose(case, self._pick(case), True)
        elif key == "enter":
            self._keep(case)
        elif key == "b" and not case.limited:
            self.aside.add(case.key)
            self._turn(self.at)
            self.app.say("Hidden until you quit. The graph is unchanged")
        elif key == "o":
            self.app.open_fact(case.relations[self._pick(case)])
        elif key in ("tab", "shift+tab"):
            self._turn((self.at + (1 if key == "tab" else -1)) % len(self.cases))
        else:
            return False
        return True

    def _choose(self, case: Case, n: int, pick: bool) -> None:
        """Move to a fact.

        @param case (Case): the conflict.
        @param n (int): the fact's place in it.
        @param pick (bool): keep the fact, letting go of the one picked longest ago when the place holds no more.
        @return (None): nothing.
        """
        id = self.here = case.relations[n].id
        if pick and id != self.picks[-1]:
            self.picks = [*(p for p in self.picks if p != id), id][-case.allowed :]
            self.sure = False
            self.begin("wipe", 0.28)

    def _keep(self, case: Case) -> None:
        """Settle a conflict, asking a second time when a fact would be deleted for good."""
        if not self.app.writable:
            return self.app.say(self.app.why_not)
        keep = self._kept(case)
        if data.fates(keep, case)[1] and not self.sure:
            self.sure = True
            return None
        self.app.settle(case, keep)
        return None

    def settled(self, case: Case, keep: list[Relation]) -> None:
        """Show that a conflict is settled.

        @param case (Case): the conflict.
        @param keep (list[Relation]): the facts that are kept.
        @return (None): nothing.
        """
        self.done, self.sure = (case, keep), False
        self.begin("wipe", 0.5)

    def draw(self, c: Canvas) -> None:
        """Draw the view.

        @param c (Canvas): the canvas.
        @return (None): nothing.
        """
        case = self._case()
        if case is None:
            return self._clean(c)
        found, done = self.found, self.done
        value = data.listed([found.name(case.value(r)) for r in done[1]]) if done else "______"
        gap: Part = (value, "ink", "b") if done else (value, "orange")
        subject: Part = (found.name(case.subject), "ink", "b")
        verb: Part = (f" {words(case.type)} ", "muted")
        c.rich(_LEFT, 1, *((subject, verb, gap) if case.side == "from" else (gap, verb, subject)))
        most = "one" if case.allowed == 1 else case.allowed
        limit = f"the schema allows {most}, the graph holds" if case.limited else "a guess, since the graph holds"
        says = "settled just now" if done else f"which is true now? {limit} {len(case.relations)}"
        c.put(_LEFT, 2, clip(says, c.width - 22), "muted")
        self._ticks(c)
        height = 8 if c.height >= 14 + 9 * min(3, len(case.relations)) else 5
        stride = height + (height == 8 or (c.height - 13) // (height + 1) >= len(case.relations))
        room = max(1, (c.height - 12) // stride)
        first = max(0, min(self._pick(case) - room + 1, len(case.relations) - room))
        for n in range(first, min(len(case.relations), first + room)):
            self._card(c, 4 + (height == 8) + (n - first) * stride, height, n, case.relations[n])
        y = 5 + (height == 8) + min(room, len(case.relations)) * stride
        for n, line in enumerate(wrap(self._says(case), c.width - 8, 2)):
            c.put(_LEFT, min(y, c.height - 6) + n, line, "hot" if self.sure else "ink")

    def _ticks(self, c: Canvas) -> None:
        """Draw a mark to a conflict, and which one is open.

        @param c (Canvas): the canvas.
        @return (None): nothing.
        """
        total, left = max(self.total, len(self.cases)), len(self.cases)
        gone = total - left
        now = gone - 1 if self.done else gone + self.at
        shown = min(total, 20)
        if cells(self._title()) + 2 * shown < c.width - 12:
            for i in range(shown):
                c.put(c.width - 3 - 2 * (shown - i), 1, "▪", "orange" if i == now and not self.done else "track")
        c.right(c.width - 4, 2, f"{gone} of {total} settled" if self.done else f"{now + 1} of {total}", "muted")

    def _title(self) -> str:
        """The conflict as a sentence with a gap where the values disagree."""
        case = self._case()
        return f"{self.found.name(case.subject)} {words(case.type)} ______" if case else ""

    def _card(self, c: Canvas, y: int, height: int, n: int, r: Relation) -> None:
        """Draw one value with its date, its source, and what the source says.

        @param c (Canvas): the canvas.
        @param y (int): the row.
        @param height (int): the height in cells.
        @param n (int): its place in the conflict.
        @param r (Relation): the fact.
        @return (None): nothing.
        """
        case = self._case()
        assert case is not None
        picked = any(k.id == r.id for k in self._kept(case))
        kept = self.done and picked
        wide, pad = c.width - 6, 2 if height > 5 else 1
        c.box(_LEFT, y, wide, height, "track")
        if picked:
            c.fill(_LEFT, y, grown(self.share("wipe"), wide), height, "white")
        gone = self.done and not kept
        ink, soft = ("muted", "muted") if gone else ("ink", "text")
        if not self.done and r.id == self.here:
            c.put(6, y + pad, "›", looks="b")
        since = f"since {day(begins(r))}"
        c.put(9, y + pad, clip(self.found.name(case.value(r)), wide - 14 - len(since)), ink, "bs" if gone else "b")
        c.right(c.width - 7, y + pad, since, "muted")
        said = self.app.quote(r)
        by = f", verified by {clean(r.certified_by)}" if r.certified_by else ""
        source = f"{self.found.source(r.id) or 'no saved source'}{self.app.kind_of_source(r)}{by}"
        c.put(9, y + pad + 1, clip(source, wide - 10), "muted")
        held = "enter keeps this one" if case.allowed == 1 else "to keep"
        act = "true now" if kept else self._fate(case, r) if gone else held if picked else ""
        if said and said[0]:
            c.put(9, y + pad + (3 if height > 5 else 2), clip(f"“{said[0]}”", wide - 12 - len(act)), soft, "i")
        c.right(c.width - 7, y + pad + (3 if height > 5 else 2), act, "leaf" if kept else ink, "" if gone else "b")

    def _fate(self, case: Case, r: Relation) -> str:
        """Say what became of a fact after settling.

        @param case (Case): the conflict.
        @param r (Relation): the fact.
        @return (str): the text.
        """
        assert self.done is not None
        return "retired" if any(x.id == r.id for x in data.fates(self.done[1], case)[0]) else "deleted"

    def _says(self, case: Case) -> str:
        """Say what keeping the picked fact does to each other one."""
        keep = self._kept(case)
        retired, deleted = data.fates(keep, case)
        name = data.listed([self.found.name(case.value(r)) for r in keep])
        old, new = (
            data.listed([self.found.name(case.value(r)) for r in rows]) if rows else "" for rows in (retired, deleted)
        )
        when = day(max(map(begins, keep)))
        if self.done:
            return f"Settled. Ask about any day before {when} and the graph still says {old}." if old else "Settled."
        if self.sure:
            gone = f"This deletes the fact that says {new} with its evidence, and any decision based on it."
            return f"{gone} It cannot be undone."
        says = f"Keep {name}"
        says += f" and the older fact, {old}, retires. It still answers for dates before {when}." if old else ""
        also = " The" if old else " and the"
        return says + (f"{also} newer fact, {new}, is deleted with its evidence." if new else "")

    def _clean(self, c: Canvas) -> None:
        """With nothing left to settle, list what else can make an answer unsafe."""
        if self.found.as_of:
            header(c, f"Reading {day(self.found.as_of)}", "0 returns to today, where conflicts are settled")
            return
        header(c, "No conflicts", "no two facts disagree", f"{self.total} settled" if self.total else "")
        low, y, i = c.height - 4, 5, 0
        skip = max(0, self.row - (low - 12))
        for name, why, rows in data.cleanup(self.found):
            if y >= low - 2:
                break
            c.rich(_LEFT, y, (f"{name}  {len(rows)}", "ink", "b"), (f"  {why}", "muted"))
            y += 1
            for _, text in rows:
                if i >= skip and y < low:
                    if i == self.row:
                        c.fill(_LEFT - 1, y, cells(clip(text, c.width - 10)) + 5, 1, "white")
                    c.put(_LEFT, y, "▪", "faint")
                    c.put(_LEFT + 2, y, clip(text, c.width - 10), looks="b" if i == self.row else "")
                    y += 1
                i += 1
            y += 1


class Walk(View):
    name, about = "walk", "choose a neighbour to start"
    tab = "Explore"

    def __init__(self, app: GraphApp) -> None:
        super().__init__(app)
        self.path: list[tuple[str, Edge | None]] = []
        self.at = 0
        self.gone = False
        self._cells: list[tuple[int, int, int]] = []

    def loaded(self) -> None:
        """Drop the stops that are gone, and start somewhere when none is left."""
        found = self.found
        known = found.entities.keys() | found.decisions.keys() | found.links.keys()
        self.path = [stop for stop in self.path if stop[0] in known]
        if not self.path and (start := next((id for id, _ in found.links.most_common(1)), next(iter(known), ""))):
            self.path = [(start, None)]
        self.at = step(self.at, 0, max(1, len(self.row())))

    def start(self, id: str, toward: str = "") -> None:
        """Start a new walk.

        @param id (str): its id.
        @param toward (str): the neighbour to pick first, or "".
        @return (None): nothing.
        """
        self.path = [(id, None)]
        rows = self.row()
        hit = (i for i, e in enumerate(rows) if e.target == toward)
        self.at = next(hit, next((i for i, e in enumerate(rows) if e.mark == "conflict"), 0))
        self.begin("line", 0.27)

    def row(self, hop: int | None = None) -> list[Edge]:
        """What can be picked at a hop: the neighbours of the thing before it, or things of one type at the start."""
        hop = len(self.path) if hop is None else hop
        if hop:
            return data.edges(self.found, self.path[hop - 1][0], self.gone)
        if self.path:
            kind = self.found.kind(self.path[0][0])
        else:
            kinds = Counter(e.type for e in self.found.entities.values())
            kind = max(kinds, key=lambda k: kinds[k], default="")
        rows = [e.id for e in self.found.entities.values() if clean(e.type) == clean(kind)]
        rows = rows or [*self.found.decisions]
        return [Edge("", id) for id in sorted(rows, key=self.app.title_of)]

    def _edge(self) -> Edge | None:
        """What is picked now, or None."""
        rows = self.row()
        return rows[step(self.at, 0, len(rows))] if rows else None

    def hints(self) -> Keys:
        """The keys of the view and what each does now.

        @return (Keys): each key and what it does.
        """
        write = [("v", "verify"), ("x", "end it")] if self.app.writable else []
        return [
            ("←→", "choose"),
            ("↓", "go there"),
            ("↑", "go back"),
            ("w", "ask why"),
            *write,
            ("o", "open the source"),
            ("c", "copy the path"),
            ("h", "current only" if self.gone else "with history"),
        ]

    def key(self, key: str) -> bool:
        """Act on a key.

        @param key (str): the key.
        @return (bool): whether the view used it.
        """
        edge = self._edge()
        if key in ("left", "right", "l", "home", "end"):
            by = {"left": -1, "home": -(10**9), "end": 10**9}.get(key, 1)
            self.at = step(self.at, by, max(1, len(self.row())))
        elif key in ("down", "j", "enter"):
            if edge:
                self.path.append((edge.target, edge if edge.label else None))
                rows = self.row()
                back = self.path[-2][0] if len(self.path) > 1 else ""
                self.at = next((i for i, e in enumerate(rows) if e.target != back), 0)
                self.begin("line", 0.27)
        elif key in ("up", "k"):
            if not self.path:
                return True
            left, _ = self.path.pop()
            self.at = next((i for i, e in enumerate(self.row()) if e.target == left), 0)
        elif key == "w":
            self._why(edge)
        elif key == "c":
            self.app.copy(self.says(), "Copied the path")
        elif key == "h":
            self.gone, self.at = not self.gone, 0
        elif key == "o" and edge and edge.relation:
            self.app.open_fact(edge.relation)
        elif key in ("v", "x") and self.app.writable:
            if edge and edge.relation and edge.relation.is_current:
                (self.app.verify if key == "v" else self.app.end)(edge.relation)
            else:
                self.app.say("Pick a current fact first")
        else:
            return False
        return True

    def _why(self, edge: Edge | None) -> None:
        """Ask about the picked fact, or about the last stop.

        @param edge (Edge | None): the picked neighbour, or None.
        @return (None): nothing.
        """
        r = edge.relation if edge else None
        name = self.app.title_of(self.path[-1][0]) if self.path else ""
        self.app.ask(f"why {self.found.sentence(r)}" if r else f"what is {name}")

    def says(self) -> str:
        """The path as text, one fact to an arrow."""
        out = self.app.title_of(self.path[0][0]) if self.path else ""
        for id, edge in self.path[1:]:
            label = edge.label if edge else "to"
            arrow = f" -[{label}]-> " if edge is None or edge.out else f" <-[{label}]- "
            out += arrow + self.app.title_of(id)
        return out

    def click(self, x: int, y: int) -> None:
        """Pick what was clicked, or open it when it was picked.

        @param x (int): the column.
        @param y (int): the row.
        @return (None): nothing.
        """
        hit = next((i for cx, cy, i in self._cells if cy == y and cx <= x < cx + 18), None)
        if hit is not None and hit == self.at:
            self.key("enter")
        elif hit is not None:
            self.at = hit

    def draw(self, c: Canvas) -> None:
        """Draw the view.

        @param c (Canvas): the canvas.
        @return (None): nothing.
        """
        found, app, hops = self.found, self.app, len(self.path) - 1
        if not self.path and not found.entities:
            header(c, "Nothing to walk yet", "+ adds a note")
            return
        here = self.path[-1][0] if self.path else ""
        name = app.title_of(here) if here else "Start anywhere"
        title = f"{app.title_of(self.path[0][0])} to {name}" if hops > 0 else name
        sub = f"{count(hops, 'hop')}, the path you took stays lit" if hops > 0 else self.about
        if found.as_of:
            sub += f", as of {day(found.as_of)}"
        kind = found.kind(here)
        facts = f"{kind}, {count(found.links[here], 'fact')}" if here else ""
        header(
            c,
            title,
            sub,
            name if hops > 0 else kind,
            facts if hops > 0 else count(found.links[here], "fact"),
            kind_ink(kind),
        )
        gap = 5 if c.height >= 30 else 4
        rows = max(1, (c.height - 13) // gap + 1)
        first = max(0, len(self.path) + 1 - rows)
        across = max(1, (c.width - 5) // 19)
        spots: dict[int, tuple[int, int]] = {}
        self._cells = []
        for hop in range(first, len(self.path) + 1):
            open_ = hop == len(self.path)
            items = self.row(hop)
            picked = self.at if open_ else self._taken(hop, items)
            begin = max(0, min(picked - across // 2, len(items) - across))
            y = 5 + (hop - first) * gap
            spots[hop] = (_LEFT + (picked - begin) * 19, y)
            self._joins(c, hop, spots, first)
            for i in range(begin, min(len(items), begin + across)):
                x = _LEFT + (i - begin) * 19
                self._name(c, x, y, items[i], open_, i == picked, hop)
                if open_:
                    self._cells.append((x, y, i))
            hidden = len(items) - across
            if hidden > 0 and open_:
                c.right(c.width - 4, y + 1, f"{picked + 1} of {len(items)}", "muted")
        self._caption(c)

    def _taken(self, hop: int, items: list[Edge]) -> int:
        """Where in a row the stop that was taken is.

        @param hop (int): the hop.
        @param items (list[Edge]): what the row holds.
        @return (int): the number.
        """
        id, edge = self.path[hop]
        same = (i for i, e in enumerate(items) if e.target == id and (edge is None or e.label == edge.label))
        return next(same, 0)

    def _joins(self, c: Canvas, hop: int, spots: dict[int, tuple[int, int]], first: int) -> None:
        """Draw the lit line down to a hop that was taken, with what the fact says beside it."""
        if hop <= first or hop == len(self.path):
            return
        (a, top), (b, y) = spots[hop - 1], spots[hop]
        path = [(a, top), (a, top + 2), (b, top + 2), (b, y)]
        last = hop == len(self.path) - 1
        c.wire(path, "ink", grown(self.share("line") if last else 1, len(trace(path))))
        c.put(a, top, "■", kind_ink(self.found.kind(self.path[hop - 1][0])))
        edge = self.path[hop][1]
        if edge:
            arrow = "" if edge.out else "← "
            c.put(b + 2, y - 2, clip(arrow + edge.label, c.width - b - 4), "muted")

    def _name(self, c: Canvas, x: int, y: int, edge: Edge, open_: bool, picked: bool, hop: int) -> None:
        """Draw one neighbour and the fact that leads to it.

        @param c (Canvas): the canvas.
        @param x (int): the column.
        @param y (int): the row.
        @param edge (Edge): the neighbour or picked fact.
        @param open_ (bool): the row is still open.
        @param picked (bool): it is picked.
        @param hop (int): the hop.
        @return (None): nothing.
        """
        name = clip(self.app.title_of(edge.target), 16)
        if picked and open_:
            c.fill(x - 1, y, cells(name) + 4, 1, "white")
        if picked and not open_:
            c.put(x, y, "■", kind_ink(self.found.kind(edge.target)))
        elif edge.mark == "conflict":
            c.put(x, y, "▪", "orange")
        fg = "hot" if edge.mark == "conflict" else "ink" if picked else "muted"
        looks = ("b" if picked else "") + ("s" if edge.mark == "gone" else "")
        c.put(x + 2, y, name, fg, looks)
        if open_ and edge.label:
            c.put(x + 2, y + 1, clip(("" if edge.out else "← ") + edge.label, 16), "muted" if picked else "faint")

    def _caption(self, c: Canvas) -> None:
        """Write the picked fact, its date, and what its source says.

        @param c (Canvas): the canvas.
        @return (None): nothing.
        """
        edge, y = self._edge(), c.height - 6
        if edge is None:
            c.put(_LEFT, y, "Nothing is joined to this.", "muted")
            return
        r = edge.relation
        if r is None:
            here = self.app.title_of(self.path[-1][0]) if self.path else ""
            ends = (here, self.app.title_of(edge.target)) if edge.out else (self.app.title_of(edge.target), here)
            c.put(_LEFT, y, clip(f"{ends[0]} {edge.label} {ends[1]}".strip(), c.width - 7), looks="b")
            return
        until = f" until {day(r.invalidated_at)}" if r.invalidated_at else ""
        bits = [f"{day(begins(r))}{until}", self.found.source(r.id) or "no saved source"]
        bits += [f"verified by {clean(r.certified_by)}"] if r.certified_by else []
        x = c.put(_LEFT, y, clip(self.found.sentence(r), c.width - 7), looks="b")
        c.put(x + 2, y, clip(", ".join(bits), max(0, c.width - 6 - x)), "muted")
        quote = self.app.quote(r)
        if pair := data.rival(self.found, r):
            c.put(_LEFT, y + 1, f"{data.also(self.found, *pair)}. 7 settles it.", "hot")
        elif quote and quote[0]:
            c.put(_LEFT, y + 1, clip(f"“{quote[0]}”", c.width - 7), "text", "i")


class Reach(View):
    name, about = "reach", "what a change here would touch"
    tab = "Impact"

    def __init__(self, app: GraphApp) -> None:
        super().__init__(app)
        self.reach: data.Reach | None = None
        self.at = 0
        self.busy = ""

    def loaded(self) -> None:
        if self.reach and not self.reach.code:
            self.app.measure(self.reach.start)

    def opened(self) -> None:
        if self.reach is None and not self.busy:
            found = self.found
            busiest = (found.called if not found.links else found.links).most_common(1)
            if busiest:
                self.app.measure(busiest[0][0])
        else:
            self.begin("rings", 1.2)

    def show(self, reach: data.Reach) -> None:
        """Show what was measured, on its widest hop.

        @param reach (data.Reach): what was measured.
        @return (None): nothing.
        """
        fresh = self.reach is None or self.reach.start != reach.start
        self.reach, self.busy = reach, ""
        self.at = (
            max(range(len(reach.hops)), key=lambda i: len(reach.hops[i]), default=0)
            if fresh
            else step(self.at, 0, max(1, len(reach.hops)))
        )
        if fresh:
            self.begin("rings", 1.2)

    def hints(self) -> Keys:
        return [
            ("←→", "nearer or further"),
            ("enter", "list these"),
            ("p", "path to one"),
            ("c", "copy as a prompt"),
            ("/", "start from another"),
            ("esc", "back"),
        ]

    def key(self, key: str) -> bool:
        """Act on a key.

        @param key (str): the key.
        @return (bool): whether the view used it.
        """
        if key == "slash":
            self.app.pick_entity(self.app.measure, code=True)
            return True
        if self.reach is None or not self.reach.hops:
            return False
        if key in ("left", "right", "up", "down", "h", "l"):
            self.at = step(self.at, 1 if key in ("right", "up", "l") else -1, len(self.reach.hops))
        elif key == "enter":
            self._list(self.reach)
        elif key == "p":
            self._trace(self.reach, self.reach.hops[self.at][0][0])
        elif key == "c":
            self.app.copy(self._prompt(self.reach), "Copied as a prompt")
        else:
            return False
        return True

    def _list(self, reach: data.Reach) -> None:
        """List everything at the picked hop.

        @param reach (data.Reach): what was measured.
        @return (None): nothing.
        """
        rows = [(id, self._label(id), self._where(id)) for id, _ in reach.hops[self.at]]
        title = f"Hop {self.at + 1} from {self._label(reach.start)}"
        self.app.choose(title, sorted(rows, key=lambda r: (r[2], r[1])), lambda id: self._trace(reach, id))

    def _trace(self, reach: data.Reach, id: str) -> None:
        """Open the walk along the shortest way to one of them.

        @param reach (data.Reach): what was measured.
        @param id (str): its id.
        @return (None): nothing.
        """
        came = {to: by for hop in reach.hops for to, by in hop}
        path = [id]
        while path[-1] != reach.start and path[-1] in came:
            path.append(came[path[-1]])
        rows = [(id, self._label(id), self._where(id)) for id in reversed(path)]
        verb = "calls its way to" if reach.code else "leads to"
        title = f"{self._label(id)} {verb} {self._label(reach.start)}"
        self.app.choose(title, rows, self.app.measure if reach.code else self.app.walk)

    def _label(self, id: str) -> str:
        """The name of an entity or a piece of code.

        @param id (str): its id.
        @return (str): the text.
        """
        found = self.found.code.get(id)
        return clean(found.name) if found else self.app.title_of(id)

    def _where(self, id: str) -> str:
        """The file of a piece of code, or the type of an entity.

        @param id (str): its id.
        @return (str): the text.
        """
        found = self.found.code.get(id)
        return clean(str(found.properties.get("path") or found.type)) if found else self.found.kind(id)

    def _prompt(self, reach: data.Reach) -> str:
        """What to paste to an agent about this reach.

        @param reach (data.Reach): what was measured.
        @return (str): the text.
        """
        lines = [
            f"Changing {self._label(reach.start)} ({reach.start}) reaches {reach.total} others. Check these first:"
        ]
        for n, hop in enumerate(reach.hops[:3], 1):
            lines += [f"- hop {n}: {self._label(id)} in {self._where(id)}" for id, _ in hop[:40]]
        return "\n".join(lines)

    def draw(self, c: Canvas) -> None:
        """Draw the view.

        @param c (Canvas): the canvas.
        @return (None): nothing.
        """
        reach = self.reach
        if reach is None or self.busy:
            header(c, self.busy or "Nothing to measure yet", "following every call" if self.busy else self.about)
            return
        hops = reach.hops
        rings = grown(self.share("rings"), len(hops)) if hops else 0
        growing = rings < len(hops)
        lit = rings - 1 if growing else self.at
        total = sum(map(len, hops[:rings]))
        plus = "+" if reach.cut else ""
        where = self._where(reach.start) + (f", {self.found.kind(reach.start).lower()}" if reach.code else "")
        header(
            c,
            self._label(reach.start),
            where,
            f"reaches {total:,}{plus}",
            f"through {count(rings, 'hop')}" if hops else "nothing",
        )
        if not hops:
            c.put(_LEFT, 5, "Nothing depends on this, so a change here stays here.", "ink")
            return
        self._rings(c, hops, rings, lit)
        rows = Counter(self._where(id) for id, _ in hops[lit])
        place, most = rows.most_common(1)[0]
        names = sorted(self._label(id) for id, _ in hops[lit] if self._where(id) == place)
        x = c.put(_LEFT, c.height - 4, f"Hop {lit + 1} is {len(hops[lit])} of them.", "code", "b")
        said = f" {most} {'is' if most == 1 else 'are'} {'in' if reach.code else 'of type'} {place}"
        said += f", from {names[0]} to {names[-1]}." if len(names) > 2 else f": {data.listed(names)}."
        c.put(x, c.height - 4, clip(said, c.width - 4 - x))

    def _rings(self, c: Canvas, hops: list[list[tuple[str, str]]], rings: int, lit: int) -> None:
        """Draw one half ring of dots to a hop, a mark to each thing on it, and the counts under them."""
        base = c.height - 7
        cx, by = c.width, base * 4 + 1
        far = min(by - 14, cx - 8)
        near = 20 if far - 20 >= 4 * len(hops) else 10
        gap = min(20.0, (far - near) / max(1, len(hops) - 1))
        ink, soft = c.palette["ink"], c.palette["faint"]
        held: set[tuple[int, int]] = set()

        def spots(radius: float, size: int) -> Iterator[tuple[int, int]]:
            for k in range(size):
                angle = math.pi * (k + 0.5) / size
                yield round(cx + radius * math.cos(angle)), round(by - radius * math.sin(angle))

        for i in range(rings):
            fg = "code" if i == lit else mix(ink, soft, i / max(1, len(hops) - 1))
            radius = near + i * gap
            for x, y in spots(radius, min(len(hops[i]), int(math.pi * radius / 3.4))):
                for a, b in ((0, 0), (1, 0), (0, 1), (1, 1)):
                    c.dot(x + a - 1, y + b - 1, fg)
                    held.add(((x + a - 1) >> 1, (y + b - 1) >> 2))
        for i in range(rings):
            radius = near + i * gap
            for x, y in spots(radius, max(4, round(math.pi * radius / 4))):
                if ((x - 1) >> 1, (y - 1) >> 2) not in held:
                    c.dot(x - 1, y - 1, "track")
        middle = c.width // 2
        c.put(middle, base, "■", "code")
        c.right(middle - 4, base + 1, "facts" if self.reach and not self.reach.code else "calls", "muted")
        c.put(middle + 4, base + 1, "hop", "muted")
        ends = [middle - 9, middle + 7]
        for i in range(rings):
            half = round((near + i * gap) / 2)
            size, number = str(len(hops[i])), str(i + 1)
            fg, looks = ("code", "b") if i == lit else ("muted", "")
            if middle - half - len(size) // 2 + len(size) < ends[0] + 1:
                c.put(middle - half - len(size) // 2, base + 1, size, fg, looks)
                ends[0] = middle - half - len(size) // 2 - 1
            if middle + half - len(number) // 2 > ends[1]:
                ends[1] = c.put(middle + half - len(number) // 2, base + 1, number, fg, looks)


class Listing(View):
    name, about = "list", ""

    def __init__(self, app: GraphApp) -> None:
        super().__init__(app)
        self.title = ""
        self.rows: list[tuple[str, str, str]] = []
        self.at = self.top = 0
        self.chosen: Callable[[str], object] = lambda _: None

    def fill(self, title: str, rows: list[tuple[str, str, str]], chosen: Callable[[str], object]) -> None:
        self.title, self.rows, self.chosen, self.at, self.top = title, rows, chosen, 0, 0

    def hints(self) -> Keys:
        return [("↑↓", "choose"), ("enter", "open it"), ("esc", "back")]

    def key(self, key: str) -> bool:
        """Act on a key.

        @param key (str): the key.
        @return (bool): whether the view used it.
        """
        moves = {"up": -1, "down": 1, "pageup": -10, "pagedown": 10}
        if key in moves:
            self.at = step(self.at, moves[key], max(1, len(self.rows)))
        elif key == "enter" and self.rows:
            self.app.back()
            self.chosen(self.rows[self.at][0])
        else:
            return False
        return True

    def click(self, x: int, y: int) -> None:
        if 4 <= y < 4 + len(self.rows) - self.top:
            hit = self.top + y - 4
            if hit == self.at:
                self.key("enter")
            else:
                self.at = hit

    def draw(self, c: Canvas) -> None:
        """Draw the view.

        @param c (Canvas): the canvas.
        @return (None): nothing.
        """
        header(c, self.title, count(len(self.rows), "match") if self.app.prompting else count(len(self.rows), "row"))
        room = c.height - 10
        self.top = max(0, min(self.top, self.at))
        self.top = max(self.top, self.at - room + 1)
        for n, (id, name, where) in enumerate(self.rows[self.top : self.top + room]):
            here = self.top + n == self.at
            if here:
                c.fill(0, 4 + n, c.width, 1, "white")
            kind = self.found.kind(id)
            c.put(_LEFT, 4 + n, "◇" if kind == "Decision" else "■", kind_ink(kind))
            c.right(c.width - 4, 4 + n, clip(where, 40), "muted")
            c.put(_LEFT + 2, 4 + n, clip(name, c.width - 12 - min(40, cells(where))), looks="b" if here else "")
        if self.app.prompting:
            c.put(_LEFT, c.height - 5, "─" * (c.width - 6), "edge")
            c.put(_LEFT, c.height - 4, "›", looks="b")


class Paper(View):
    name, about = "source", ""

    def __init__(self, app: GraphApp) -> None:
        super().__init__(app)
        self.version, self.source, self.line = "", "", ""
        self.text = ""
        self.top: int | None = 0

    def fill(self, version: str, source: str, line: str) -> None:
        self.version, self.source, self.line, self.text, self.top = version, source, line, "", None

    def hints(self) -> Keys:
        return [("↑↓", "scroll"), ("c", "copy the text"), ("esc", "back")]

    def key(self, key: str) -> bool:
        """Act on a key.

        @param key (str): the key.
        @return (bool): whether the view used it.
        """
        moves = {"up": -1, "k": -1, "down": 1, "j": 1, "pageup": -15, "pagedown": 15, "space": 15}
        if key in moves:
            self.top = max(0, (self.top or 0) + moves[key])
        elif key == "c":
            self.app.copy(self.text, "Copied the text")
        else:
            return False
        return True

    def draw(self, c: Canvas) -> None:
        """Draw the view.

        @param c (Canvas): the canvas.
        @return (None): nothing.
        """
        held = self.found.versions.get(self.version)
        title = held.metadata.get("title") if held else None
        kind = held.metadata.get("type") if held else None
        when = day(held.event_time) if held and held.event_time else ""
        header(
            c,
            clean(title) if isinstance(title, str) else clean(self.source),
            clean(self.source),
            when,
            clean(kind) if isinstance(kind, str) else "",
        )
        if not self.text:
            c.put(_LEFT, 5, "The text of this source was not saved." if not held else "Reading it", "muted")
            return
        lines: list[tuple[str, bool]] = []
        wide = min(96, c.width - 8)
        wanted = " ".join(self.line.split())
        for block in self.text.split("\n\n"):
            joined = " ".join(block.split())
            if wanted and wanted in joined:
                before, _, after = joined.partition(wanted)
                for part, lit in ((before, False), (wanted, True), (after, False)):
                    lines += [(clean(line), lit) for line in wrap(part, wide, 99)]
            else:
                lines += [(clean(line), False) for raw in block.split("\n") for line in wrap(raw, wide, 99)]
            lines.append(("", False))
        room = c.height - 8
        if self.top is None:
            first = next((i for i, (_, lit) in enumerate(lines) if lit), 0)
            self.top = max(0, first - room // 3)
        self.top = max(0, min(self.top, len(lines) - room))
        for n, (line, lit) in enumerate(lines[self.top : self.top + room]):
            if lit:
                c.fill(0, 4 + n, c.width, 1, "white")
            c.put(_LEFT + 1, 4 + n, line, "ink" if lit else "text", "b" if lit else "")


class Help(View):
    name, about = "keys", "the keys that work in every view, and in the one you came from"

    def __init__(self, app: GraphApp) -> None:
        super().__init__(app)
        self.other: View | None = None

    def hints(self) -> Keys:
        return [("1-9", "open a view"), ("esc", "back")]

    def draw(self, c: Canvas) -> None:
        """Draw the view.

        @param c (Canvas): the canvas.
        @return (None): nothing.
        """
        header(c, "All keys", self.about)
        for n, view in enumerate(self.app.main):
            c.put(_LEFT, 5 + n, str(n + 1), looks="b")
            c.put(_LEFT + 3, 5 + n, view.tab, "ink")
            c.put(_LEFT + 13, 5 + n, clip(view.about, max(0, c.width // 2 - 20)), "muted")
        x = c.width // 2 + 2
        c.put(x, 4, "in every view", "muted")
        for n, (key, text) in enumerate(self.app.everywhere()):
            c.put(x, 5 + n, key, looks="b")
            c.put(x + 9, 5 + n, clip(text, c.width - x - 12))
        c.put(_LEFT, 4, "views", "muted")
        low, keys = c.height - 3, self.other.hints() if self.other else []
        y = 6 + max(len(self.app.main), len(self.app.everywhere()))
        y += y + len(keys) < low
        if self.other and y <= low:
            c.put(_LEFT, y - 1, f"in {self.other.tab or self.other.name}", "muted")
            rows = max(1, low - y + 1)
            for n, (key, text) in enumerate(keys[: 2 * rows]):
                left, tab = (x, 9) if n >= rows else (_LEFT, 13)
                edge = x if n < rows < len(keys) else c.width - 3
                c.put(left, y + n % rows, key, looks="b")
                c.put(left + tab, y + n % rows, clip(text, edge - left - tab - 1))
