from __future__ import annotations

import asyncio
import os
import re
from asyncio.subprocess import DEVNULL, PIPE
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import replace
from datetime import date, datetime, timedelta, timezone
from functools import lru_cache
from pathlib import Path
from typing import Any

from rich.segment import Segment
from rich.style import Style
from textual import events, on, work
from textual.app import App, ComposeResult
from textual.binding import Binding
from textual.containers import Vertical
from textual.screen import ModalScreen
from textual.strip import Strip
from textual.widget import Widget
from textual.widgets import Input, Static, TextArea

from .. import _ops
from .._install import server_command
from .._look import BARS, DARK, LIGHT, LOGO, Canvas, cells, clip, count
from .._shell import wrote
from ..client import SelfGraph
from ..errors import SelfGraphError
from ..models import DecisionTrace, Relation
from ..runtime import (
    SYNC_GLOBS,
    GraphSettings,
    _switch,
    build_graph,
    check_settings,
    scan_folder,
    sync_files,
    sync_glob,
)
from ..studio.server import _agents, _person
from . import data
from .data import Case, Snapshot, begins, clean, day
from .data import on as on_day
from .launch import Launch
from .views import (
    Ask,
    Connect,
    Help,
    History,
    Keys,
    Lines,
    Listing,
    Paper,
    Reach,
    Replay,
    Settle,
    Time,
    View,
    Walk,
    Wall,
)

__all__ = ["GraphApp", "StripApp", "run_tui"]

_POLL_SECONDS = 2.0
_FRAME = 1 / 30
_BLINK_SECONDS = 0.5
_LAUNCH = (64, 24)
_SMALL = (48, 16)
_DAILY = 4
_HINTS = 4


@lru_cache(maxsize=4096)
def _style(fg: str, bg: str, looks: str) -> Style:
    return Style(
        color=fg, bgcolor=bg, bold="b" in looks, italic="i" in looks, underline="u" in looks, strike="s" in looks
    )


class Stage(Widget, can_focus=True):
    def __init__(self, paint: Callable[[Canvas], None], palette: Callable[[], dict[str, str]]) -> None:
        super().__init__()
        self._paint, self._palette = paint, palette
        self.canvas: Canvas | None = None

    def redraw(self) -> None:
        """Draw the screen again on the next frame."""
        self.canvas = None
        self.refresh()

    def on_resize(self) -> None:
        self.redraw()

    def render_line(self, y: int) -> Strip:
        """Give Textual one row, drawing the whole screen first when it is out of date.

        @param y (int): the row.
        @return (Strip): the row.
        """
        canvas = self.canvas
        if canvas is None:
            canvas = self.canvas = Canvas(self.size.width, self.size.height, self._palette())
            self._paint(canvas)
        if y >= canvas.height:
            return Strip.blank(self.size.width)
        return Strip([Segment(text, _style(fg, bg, looks)) for text, fg, bg, looks in canvas.runs(y)])


class Note(ModalScreen[tuple[str, str]]):
    BINDINGS = [Binding("escape", "dismiss(None)", "Close"), Binding("ctrl+s", "save", "Save", priority=True)]

    def compose(self) -> ComposeResult:
        with Vertical(classes="box"):
            yield Static("Add a note", classes="title")
            yield TextArea()
            yield Input(placeholder="source id, such as note:billing-db (optional)")
            yield Static("[b]ctrl s[/b] save   [b]tab[/b] source id   [b]esc[/b] cancel", classes="hint")

    def action_save(self) -> None:
        """Close with the note, unless it is empty."""
        text = self.query_one(TextArea).text.strip()
        if text:
            self.dismiss((text, self.query_one(Input).value.strip()))


class _Base(App[Any]):
    CSS_PATH = "tui.tcss"
    TITLE = "SelfGraph"
    ENABLE_COMMAND_PALETTE = False

    def __init__(self, graph: SelfGraph, settings: GraphSettings, project: Path) -> None:
        super().__init__()
        self.graph, self._settings, self.project = graph, settings, project
        self.loaded: Snapshot | None = None
        self.palette = LIGHT
        self.offline = False
        self.stage = Stage(self._paint, lambda: self.palette)

    def _paint(self, c: Canvas) -> None:
        raise NotImplementedError

    async def _changed(self) -> bool:
        """Whether another process wrote or a planned date came since the graph was read, noting a silent store."""
        try:
            now = await _ops.write_generation(await self.graph._reader(), self.graph.namespace)
        except (SelfGraphError, OSError, RuntimeError):
            self.offline = True
            return False
        self.offline = False
        if self.loaded is None:
            return False
        return now != self.loaded.generation or (self.loaded.due is not None and _ops.now() >= self.loaded.due)


class GraphApp(_Base):
    BINDINGS = [Binding("ctrl+c", "quit", "Quit", priority=True, show=False)]

    def __init__(
        self,
        graph: SelfGraph,
        settings: GraphSettings,
        project: Path,
        first: str = "history",
        given: Mapping[str, Any] | None = None,
    ) -> None:
        super().__init__(graph, settings, project)
        self.joined: list[str] = []
        self.launch: Launch | None = None
        self._given = {**(given or {})}
        self.opened = [graph]
        self._read_only = _switch(settings.read_only)
        self.as_of: date | None = None
        self.code = False
        self.main: list[View] = [view(self) for view in (History, Ask, Wall, Settle, Lines, Time, Replay, Walk, Reach)]
        self.connect = Connect(self)
        self.views = {v.name: v for v in (*self.main, Listing(self), Paper(self), Help(self), self.connect)}
        self.stack: list[View] = [self.views["history"]]
        self._first = first
        self._stale: set[str] = set()
        self._tabs: list[tuple[int, int, str]] = []
        self._quotes: dict[tuple[str, int], tuple[str, str] | None] = {}
        self._said, self._until = "", 0.0
        self._sure: tuple[str, Callable[[], None]] | None = None
        self._submit: Callable[[str], object] | None = None
        self._live: Callable[[str], object] | None = None
        self._then: tuple[str, ...] | None = None
        self._leave = False

    def compose(self) -> ComposeResult:
        """Lay out the drawing and the line for typing."""
        yield self.stage
        yield Input(id="prompt", select_on_focus=False)

    def on_mount(self) -> None:
        """Start the launch, read the graph, and start watching it."""
        self._clock = self.set_interval(_FRAME, self._tick, pause=True)
        self.stage.focus()
        if self._first == "history" and self.animation_level != "none":
            self.launch = Launch()
            self._clock.resume()
        self._load()
        self.set_interval(_POLL_SECONDS, self._poll)
        self.set_interval(_BLINK_SECONDS, self._blink)

    @property
    def home(self) -> str:
        return clean(self.project.name) or "this folder"

    @property
    def blank(self) -> bool:
        """Whether nothing was ever saved here."""
        history = self.main[0]
        return isinstance(history, History) and not history.writes and self.as_of is None

    def _blink(self) -> None:
        if self.loaded is not None and self.connect.waiting and self.view in (self.main[0], self.connect):
            self.stage.redraw()

    @property
    def view(self) -> View:
        return self.stack[-1]

    @property
    def snapshot(self) -> Snapshot:
        assert self.loaded is not None
        return self.loaded

    @property
    def writable(self) -> bool:
        return not self._read_only and self.as_of is None

    @property
    def why_not(self) -> str:
        return "The graph is open read-only" if self._read_only else "A past day cannot be changed. Return to today"

    @property
    def where(self) -> str:
        """What sets this graph apart: its namespace, and anything that limits it."""
        bits = [clean(self.graph.namespace)] if self.graph.namespace != "default" else []
        bits += ["read-only"] if self._read_only else []
        bits += ["the store is not answering"] if self.offline else []
        return ", ".join(bits)

    @property
    def prompting(self) -> bool:
        return bool(self.query_one("#prompt").display)

    def everywhere(self) -> Keys:
        return [
            ("/", "search"),
            ("esc", "go back"),
            *([("0", "back to today")] if self.as_of else []),
            ("+", "add a note"),
            ("N", "open another namespace"),
            ("C", "hide the code index" if self.code else "show the code index"),
            ("R", "read the graph again"),
            ("T", "light or dark"),
            ("?", "these keys"),
            ("q", "quit"),
        ]

    def _tick(self) -> None:
        """Move what is moving by one frame, and stop the clock when nothing is."""
        self.view.tick()
        if self.launch and self.launch.done:
            self.launch = None
        if not self.view.moving and not self.connect.moving and self.launch is None:
            self._clock.pause()
        self.stage.redraw()

    def redraw(self) -> None:
        """Draw the screen again, and start the clock when something moves."""
        self.stage.redraw()
        if self.view.moving or self.connect.moving or self.launch:
            self._clock.resume()

    def _paint(self, c: Canvas) -> None:
        """Draw the launch, the view on screen, or why there is none.

        @param c (Canvas): the canvas.
        @return (None): nothing.
        """
        if c.width < _SMALL[0] or c.height < _SMALL[1]:
            c.put(1, 1, clip(f"Make this window at least {_SMALL[0]} by {_SMALL[1]}", c.width - 2))
            return
        page = Canvas(c.width, c.height - self.top, c.palette)
        if self.launch and self._launching(page, self.launch):
            c.rows[self.top :] = page.rows
            if not self.launch.opening:
                self._tab_line(c)
            return
        if self.loaded is None:
            c.put(3, 1, LOGO)
            c.put(6, 1, "SelfGraph", looks="b")
            c.put(6, 2, "the store is not answering" if self.offline else "reading the graph", "muted")
            return
        self.view.draw(page)
        self._foot(page)
        c.rows[self.top :] = page.rows
        self._tab_line(c)

    @property
    def top(self) -> int:
        """The rows above a view, for the line that names the views."""
        return 2 if self.size.height >= 20 and (self.loaded is None or not self.blank) else 0

    def number(self, name: str) -> int:
        """The key that opens a view. @param name (str): the view. @return (int): its number."""
        return 1 + next(n for n, view in enumerate(self.main) if view.name == name)

    def _tab_line(self, c: Canvas) -> None:
        """Name the views on the first line, the everyday ones first and the open one marked, as many as fit.

        @param c (Canvas): the whole screen.
        @return (None): nothing.
        """
        self._tabs = []
        if not self.top:
            return
        here = next((view for view in reversed(self.stack) if view in self.main), self.main[0])
        left = len(self.snapshot.cases)
        rows = [
            (f"{n}", view.tab + (f" {left}" if view.name == "settle" and left else ""), view)
            for n, view in enumerate(self.main, 1)
        ]
        fits = [
            rows,
            [row for n, row in enumerate(rows) if n < _DAILY or row[2] is here],
            [r for r in rows if r[2] is here],
        ]
        rows = next((some for some in fits if sum(cells(text) + 5 for _, text, _ in some) + 15 <= c.width), fits[-1])
        x = 3
        for key, text, view in rows:
            if view is self.main[_DAILY]:
                x = c.put(x, 0, "│", "edge") + 2
            marked, hot = view is here, view.name == "settle" and left
            if marked:
                c.fill(x - 1, 0, cells(text) + 4, 1, "white")
            self._tabs.append((x - 1, x + cells(text) + 3, view.name))
            c.put(x, 0, key, "ink" if marked else "muted", "b")
            x = c.put(x + 2, 0, text, "hot" if hot else "ink" if marked else "text", "b" * marked) + 3
        full = len(rows) == len(self.main) or x + 20 > c.width
        c.right(c.width - 4, 0, "? help" if full else "1-9 views   ? help", "muted")

    def _launching(self, c: Canvas, launch: Launch) -> bool:
        """Draw the opening, or the history as far as its climbing dot has come.

        @param c (Canvas): the canvas.
        @param launch (Launch): the launch.
        @return (bool): False when the view should be drawn as usual.
        """
        history = self.main[0]
        assert isinstance(history, History)
        if min(c.width - _LAUNCH[0], c.height - _LAUNCH[1]) < 0 or self.offline or self.view is not history:
            self.launch = None
            return False
        if launch.opening:
            if self.loaded is not None and not self.blank:
                history.draw(Canvas(c.width, c.height, self.palette))
            launch.draw(c, (4, 6 if self.blank else history.foot))
            return True
        if self.blank:
            self.launch = None
            self.connect.begin("rows", 0.5)
            return False
        history.draw(c)
        history.climb(c, launch)
        self._foot(c)
        return True

    def _foot(self, c: Canvas) -> None:
        """Write the keys of the view, or what just happened, on the last line."""
        y = c.height - 2
        if self._sure:
            c.rich(3, y, (clip(self._sure[0], c.width - 34), "ink", "b"))
            c.right(c.width - 4, y, "enter yes   any other key no", "muted")
            return
        if self._said:
            c.put(3, y, clip(self._said, c.width - 7), looks="b")
            return
        x, hints = 3, self.view.hints()
        if self.prompting:
            c.put(3, y - 2, "›", looks="b")
            hints = [("enter", "go"), ("esc", "cancel")] if self.view.name not in ("list", "facts") else hints
        main = self.view in self.main and not self.blank
        if main and not self.top:
            c.right(c.width - 4, y, "? help", "muted")
        for key, text in hints[:_HINTS] if main else hints:
            if x + cells(key) + cells(text) + 1 > c.width - (3 if self.top or not main else 12):
                break
            x = c.put(x, y, key, looks="b")
            x = c.put(x + 1, y, text, "muted") + 3

    def say(self, text: str) -> None:
        """Show a message on the last line for a few seconds.

        @param text (str): the text.
        @return (None): nothing.
        """
        self._said = clean(text)
        self.redraw()
        self.set_timer(0.2 if self.animation_level == "none" else 3.0, lambda: self._hush(text))

    def _hush(self, text: str) -> None:
        if self._said == clean(text):
            self._said = ""
            self.redraw()

    def sure(self, text: str, then: Callable[[], None]) -> None:
        """Ask for enter before doing something.

        @param text (str): the text.
        @param then (Callable[[], None]): what to do on enter.
        @return (None): nothing.
        """
        self._sure = (text, then)
        self.redraw()

    async def attempt(self, call: Awaitable[Any]) -> tuple[bool, Any]:
        """Await a graph call, saying so when it fails.

        @param call (Awaitable[Any]): the call.
        @return (tuple[bool, Any]): whether it worked, and its result.
        """
        try:
            return True, await call
        except (SelfGraphError, OSError, RuntimeError) as exc:
            self.say(str(exc))
            return False, None

    @work(exclusive=True, group="load")
    async def _load(self, said: str = "", wait: float = 0.0) -> None:
        """Read the graph and bring every view up to date, each when it is next shown."""
        await asyncio.sleep(wait)
        before, blank = self.loaded, self.blank
        done, found = await self.attempt(data.load(self.graph, self.as_of, self.code))
        if not done:
            self.offline = before is None
            return self.redraw()
        self.loaded = found
        if before is None or before.generation != found.generation:
            self._quotes.clear()
        self._stale = set(self.views)
        self._refresh_view()
        if before is None:
            self._open_first()
        elif blank and not self.blank and self.animation_level != "none" and self.view is self.main[0]:
            self.launch, said = Launch(), ""
            self.launch.climb()
        if self._then:
            key, self._then = self._then, None
            if case := next((c for c in found.cases if c.key == key), None):
                self.settle_case(case)
        if said == "live" and before is not None and before.generation == found.generation:
            said = "A planned date has come"
        elif said == "live" and before is not None:
            fresh = {r.id for r in found.live} - {r.id for r in before.live}
            said = f"{count(len(fresh), 'new fact')} saved just now" if fresh else "The graph changed just now"
        if said:
            self.say(said)
        self.redraw()

    def _open_first(self) -> None:
        """Show the first view once the graph is read."""
        if self.launch:
            self.launch.ready()
        else:
            self.view.opened()
        if self._first != "history":
            self.show(self._first)

    def _refresh_view(self) -> None:
        if self.view.name in self._stale:
            self._stale.discard(self.view.name)
            self.view.loaded()

    @work(exclusive=True, group="poll")
    async def _poll(self) -> None:
        """Reload when another process wrote to the graph or a planned date came."""
        was = self.offline
        if self.loaded is None:
            if self.offline:
                self._load()
        elif self.as_of is None and await self._changed():
            self._load("live")
        if was != self.offline:
            self.redraw()

    def show(self, name: str) -> None:
        """Open a view over the one on screen, or go back to it when it is already underneath."""
        view = self.views[name]
        self._hide_prompt()
        if view in self.stack:
            del self.stack[self.stack.index(view) + 1 :]
        else:
            self.stack.append(view)
        self._refresh_view()
        view.opened()
        self.redraw()

    def back(self) -> None:
        """Close the view on screen and show the one under it."""
        self._hide_prompt()
        if len(self.stack) > 1:
            self.stack.pop()
            self._refresh_view()
        self.redraw()

    def press(self, key: str) -> None:
        """Give a key to the view on screen, and to the app when the view has no use for it."""
        if self.launch and self.loaded is not None:
            self.launch = None
            if key in ("enter", "space", "escape"):
                return self.redraw()
        if self._sure:
            (_, then), self._sure = self._sure, None
            if key in ("enter", "y"):
                then()
            return self.redraw()
        self._said = ""
        if self.loaded is None:
            if key == "q":
                self.exit()
            return None
        if not self.view.key(key):
            self._press_anywhere(key)
        return self.redraw()

    def _press_anywhere(self, key: str) -> None:
        if key.isdigit() and 1 <= int(key) <= len(self.main):
            self.show(self.main[int(key) - 1].name)
        elif key in ("escape", "backspace"):
            self.back()
        elif key == "0" and self.as_of is not None:
            self.as_of = None
            self._load("Back to today")
        elif key == "slash":
            self.pick_entity(self.walk)
        elif key == "question_mark":
            help_ = self.views["keys"]
            assert isinstance(help_, Help)
            help_.other = self.view if self.view is not help_ else help_.other
            self.show("keys")
        elif key == "plus":
            self._add() if self.writable else self.say(self.why_not)
        elif key == "N":
            self._namespaces()
        elif key == "C":
            self.code = not self.code
            self._load("Showing the code index" if self.code else "The code index is hidden")
        elif key == "R":
            self._load("Read again")
        elif key == "T":
            self.palette = LIGHT if self.palette is DARK else DARK
            self.screen.set_class(self.palette is DARK, "-dark-look")
        elif key == "q":
            self.exit()

    def on_key(self, event: events.Key) -> None:
        """Send a key to the line for typing when it is open, else to the view.

        @param event (events.Key): the event.
        @return (None): nothing.
        """
        if len(self.screen_stack) > 1:
            return
        if self.prompting:
            if event.key == "escape":
                self._hide_prompt()
                if self.view.name == "list":
                    self.back()
                self.redraw()
            elif event.key in ("up", "down", "tab", "pageup", "pagedown"):
                self.view.key(event.key)
                event.prevent_default()
                self.redraw()
            return
        event.prevent_default()
        event.stop()
        self.press(event.key)

    def on_click(self, event: events.Click) -> None:
        if self.launch:
            self.launch = None
            self.redraw()
        elif self.loaded is not None and len(self.screen_stack) == 1:
            tab = next((name for a, b, name in self._tabs if event.y == 0 and a <= event.x < b), None)
            if tab:
                self.show(tab)
            else:
                self.view.click(event.x, event.y - self.top)
            self.redraw()

    def on_mouse_scroll_down(self) -> None:
        self._scroll("down")

    def on_mouse_scroll_up(self) -> None:
        self._scroll("up")

    def _scroll(self, key: str) -> None:
        if self.loaded is not None and len(self.screen_stack) == 1 and self.view.name not in ("walk", "settle"):
            self.view.key(key)
            self.redraw()

    def prompt(
        self,
        hint: str,
        value: str,
        submit: Callable[[str], object],
        live: Callable[[str], object] | None = None,
        leave: bool = False,
    ) -> None:
        """Open the line at the bottom for typing.

        @param hint (str): what to type, shown while it is empty.
        @param value (str): what it starts with.
        @param submit (Callable[[str], object]): called with the text on enter.
        @param live (Callable[[str], object] | None): called as the text changes.
        @param leave (bool): let a number or "?" typed first open a view or the help, as it does elsewhere.
        @return (None): nothing.
        """
        box = self.query_one("#prompt", Input)
        self._leave = leave
        self._submit, self._live = submit, live
        box.placeholder, box.display = hint, True
        box.value = value
        box.cursor_position = len(value)
        box.focus()
        self.redraw()

    def _hide_prompt(self) -> None:
        """Close the line for typing."""
        box = self.query_one("#prompt", Input)
        if box.display:
            box.display = False
            self._live = None
            self.stage.focus()

    @on(Input.Changed, "#prompt")
    def _typed(self, event: Input.Changed) -> None:
        """Follow the line for typing as its text changes.

        @param event (Input.Changed): the event.
        @return (None): nothing.
        """
        if self._leave and event.value:
            self._leave = False
            if event.value in "123456789?":
                self._hide_prompt()
                return self.press({"?": "question_mark"}.get(event.value, event.value))
        if self._live and self.prompting:
            self._live(event.value)
            self.redraw()

    @on(Input.Submitted, "#prompt")
    def _submitted(self, event: Input.Submitted) -> None:
        """Hand over what was typed.

        @param event (Input.Submitted): the event.
        @return (None): nothing.
        """
        submit = self._submit
        self._hide_prompt()
        if submit and (event.value.strip() or self.view.name in ("list", "facts")):
            submit(event.value)
        self.redraw()

    @work(exclusive=True, group="write")
    async def install(self, agent: str) -> None:
        """Run selfgraph install for an agent, as the command line would, and show what it wrote."""
        command, args = server_command(bare=False)
        command = [command, *args[:-1], "install", agent]
        for key, value in self._given.items():
            flag = f"--{key.replace('_', '-')}"
            command += [flag] * value if isinstance(value, bool) else [f"{flag}={value}"]
        env = {k: v for k, v in os.environ.items() if k != "SELFGRAPH_OUTPUT"}
        try:
            run = await asyncio.create_subprocess_exec(
                *command, cwd=self.project, env=env, stdin=DEVNULL, stdout=PIPE, stderr=PIPE
            )
            out, err = (part.decode(errors="replace") for part in await run.communicate())
        except OSError as exc:
            out, err, code = "", str(exc), 1
        else:
            code = run.returncode or 0
        self.connect.busy = ""
        rows, rest = wrote(out.splitlines()) if not code else ([], [])
        if rows:
            self.connect.set_up(agent, rows)
            self.joined += [agent] if agent not in self.joined else []
        else:
            rest = (err or out).strip().splitlines()
        if rest or not rows:
            self.say(re.sub(r"^error(\[\w+\])?: ", "", rest[0]) if rest else f"install {agent} wrote nothing")
        self.redraw()

    def install_line(self, agent: str) -> str:
        """The command that connects an agent to this graph, with no credential in it."""
        line = f"{_agents(self._settings, self.project)['install']} {agent}"
        return f"{line} --read-only" if self._read_only else line

    def ask_folder(self) -> None:
        if self.writable:
            self.prompt("a folder of text files, such as docs", "", self._sync_folder)
        else:
            self.say(self.why_not)

    @work(exclusive=True, group="write")
    async def _sync_folder(self, name: str) -> None:
        """Read a folder of text files into the graph, as selfgraph sync does.

        @param name (str): the folder.
        @return (None): nothing.
        """
        folder = Path(name.strip()).expanduser()
        folder = folder if folder.is_absolute() else self.project / folder
        if not folder.is_dir():
            return self.say(f"{name.strip()} is not a folder")
        self._said = f"Reading {clean(folder.name)}"
        self.redraw()
        scan = scan_folder(folder, [sync_glob(pattern) for pattern in SYNC_GLOBS])
        done, result = await self.attempt(sync_files(self.graph, folder, scan, scan.found.keys()))
        if done:
            changed = [s for s in result.sources if s.status not in ("unchanged", "failed")]
            failed = count(len(result.sources) - sum(s.status != "failed" for s in result.sources), "file")
            lost = "" if failed.startswith("0 ") else f", {failed} could not be read"
            said = f"Read {count(len(changed), 'file')} from {clean(folder.name)}{lost}"
            self._load(said if result.sources else f"No text files in {clean(folder.name)}")
        return None

    def title_of(self, id: str) -> str:
        """The title of a decision, or the name of an entity.

        @param id (str): its id.
        @return (str): the text.
        """
        found = self.snapshot
        decision = found.decisions.get(id)
        return clean(decision.title) if decision else found.name(id)

    def choose(self, title: str, rows: list[tuple[str, str, str]], chosen: Callable[[str], object]) -> None:
        """Show a list to pick one row from.

        @param title (str): the heading.
        @param rows (list[tuple[str, str, str]]): the rows, each an id, a name, and a remark.
        @param chosen (Callable[[str], object]): called with the id that is picked.
        @return (None): nothing.
        """
        view = self.views["list"]
        assert isinstance(view, Listing)
        view.fill(title, rows, chosen)
        self.show("list")

    def pick_entity(self, chosen: Callable[[str], object], code: bool = False) -> None:
        """Find one thing by name or alias, as it is typed.

        @param chosen (Callable[[str], object]): called with its id.
        @param code (bool): look in the code index too.
        @return (None): nothing.
        """
        found, view = self.snapshot, self.views["list"]
        assert isinstance(view, Listing)
        rows = [
            (" ".join([clean(e.name), *e.aliases]).casefold(), e.id, clean(e.name), clean(e.type))
            for e in [*found.entities.values(), *(found.code.values() if code and not self.code else ())]
        ]
        rows += [(clean(d.title).casefold(), d.id, clean(d.title), "Decision") for d in found.decisions.values()]
        rows.sort(key=lambda r: (-found.links[r[1]] - found.called[r[1]], r[2].casefold()))

        def narrow(text: str) -> None:
            wanted = text.casefold().split()
            hits = [r for r in rows if all(word in r[0] for word in wanted)]
            hits.sort(key=lambda r: not (wanted and r[0].startswith(wanted[0])))
            view.fill("Find", [r[1:] for r in hits[:500]], chosen)

        narrow("")
        self.show("list")
        self.prompt("a name or an alias", "", lambda _: view.key("enter") or self.back(), live=narrow)

    def copy(self, text: str, said: str) -> None:
        """Copy text to the clipboard and say so.

        @param text (str): the text.
        @param said (str): what to say.
        @return (None): nothing.
        """
        self.copy_to_clipboard(text)
        self.say(said)

    def walk(self, id: str, toward: str = "") -> None:
        """Open the walk at one entity or decision.

        @param id (str): its id.
        @param toward (str): the neighbour to pick first, or "".
        @return (None): nothing.
        """
        view = self.views["walk"]
        assert isinstance(view, Walk)
        if id not in self.snapshot.entities and id not in self.snapshot.decisions and id not in self.snapshot.links:
            return self.say(f"{id} is not in the graph now")
        self.show("walk")
        view.start(id, toward)
        return self.redraw()

    def settle_case(self, case: Case) -> None:
        """Open the settle view on a conflict, returning to today first.

        @param case (Case): the conflict.
        @return (None): nothing.
        """
        view = self.views["settle"]
        assert isinstance(view, Settle)
        if self.as_of is not None:
            self.as_of, self._then = None, case.key
            self._load()
            return
        self.show("settle")
        view.open(case)

    def ask_about(self, decision: DecisionTrace) -> None:
        self.ask(f"why {clean(decision.title)}")

    def read_day(self, at: date | None, here: bool = False) -> None:
        """Read the graph as of the end of a day, or now, and show it in the time view.

        @param at (date | None): the day, or None for now.
        @param here (bool): the time view asked, and is already on screen.
        @return (None): nothing.
        """
        if at is not None and at >= datetime.now(timezone.utc).date():
            at = None
        if at != self.as_of:
            self.as_of = at
            self._load(wait=0.15 if here else 0.0)
        if not here:
            self.show("time")

    def open_write(self, before: date) -> None:
        """Open the history at the newest write of a day or before it.

        @param before (date): the day.
        @return (None): nothing.
        """
        view = self.views["history"]
        assert isinstance(view, History)
        self.show("history")
        view.at = next((i for i, w in enumerate(view.writes) if w.at <= before), 0)

    def quote(self, r: Relation | None) -> tuple[str, str] | None:
        """What the source of a fact says, read once and drawn when it arrives."""
        if r is None:
            return None
        key = (r.id, r.revision)
        if key not in self._quotes:
            self._quotes[key] = None
            self._read_quote(r)
        return self._quotes[key]

    @work(group="quote")
    async def _read_quote(self, r: Relation) -> None:
        """Read what the source of a fact says, and draw it.

        @param r (Relation): the fact.
        @return (None): nothing.
        """
        done, said = await self.attempt(data.quote(self.graph, self.snapshot, r))
        if done:
            self._quotes[r.id, r.revision] = said
            self.redraw()

    def kind_of_source(self, r: Relation) -> str:
        """The saved type of a fact's source, such as ", meeting notes", or "".

        @param r (Relation): the fact.
        @return (str): the text.
        """
        said = self.snapshot.said.get(r.id)
        held = self.snapshot.versions.get(said[0].version) if said else None
        kind = held.metadata.get("type") if held else None
        return f", {clean(kind)}" if isinstance(kind, str) else ""

    @work(exclusive=True, group="source")
    async def open_fact(self, r: Relation) -> None:
        """Open the source of a fact at the sentence that says it.

        @param r (Relation): the fact.
        @return (None): nothing.
        """
        said = self.snapshot.said.get(r.id)
        if not said:
            return self.say("This fact has no saved source")
        done, quote = await self.attempt(data.quote(self.graph, self.snapshot, r))
        self.open_source(said[0].version, said[0].source, quote[0] if done and quote else "")

    @work(exclusive=True, group="paper")
    async def open_source(self, version: str, source: str, line: str = "") -> None:
        """Show the text of a source with one line of it lit.

        @param version (str): the source version, or "" when none was saved.
        @param source (str): the source id.
        @param line (str): the line.
        @return (None): nothing.
        """
        if not source:
            return self.say("This has no saved source")
        view = self.views["source"]
        assert isinstance(view, Paper)
        view.fill(version, source, line)
        self.show("source")
        done, held = await self.attempt(data.texts(self.graph, [version] if version else []))
        if done:
            view.text = held.get(version, "")
            self.redraw()

    @work(exclusive=True, group="ask")
    async def ask(self, question: str) -> None:
        """Answer a question in the ask view.

        @param question (str): the question.
        @return (None): nothing.
        """
        view = self.views["ask"]
        assert isinstance(view, Ask)
        view.busy = clean(question)
        self.show("ask")
        most = 4 if self.size.height > 30 else 3
        done, proof = await self.attempt(data.prove(self.graph, self.snapshot, question, most))
        view.busy = ""
        if done:
            view.show(proof)
        self.redraw()

    @work(exclusive=True, group="reach")
    async def measure(self, id: str) -> None:
        """Follow everything one thing reaches, in the reach view."""
        view = self.views["reach"]
        assert isinstance(view, Reach)
        if self.view is not view:
            self.show("reach")
        done, reach = await self.attempt(data.reach(self.graph, self.snapshot, id))
        if done:
            view.show(reach)
        self.redraw()

    @work(exclusive=True, group="write")
    async def settle(self, case: Case, keep: list[Relation]) -> None:
        """Keep the picked facts of a conflict and retire or delete the others."""
        done, _ = await self.attempt(data.settle(self.graph, keep, case, _person(self.project)))
        view = self.views["settle"]
        assert isinstance(view, Settle)
        if done:
            view.settled(case, keep)
        self._load()

    @work(exclusive=True, group="write")
    async def verify(self, r: Relation) -> None:
        """Certify a fact in the git name, or remove its certification.

        @param r (Relation): the fact.
        @return (None): nothing.
        """
        held = self.graph.relations
        call = held.uncertify(r.id) if r.certified_by else held.certify(r.id, by=_person(self.project))
        done, _ = await self.attempt(call)
        if done:
            self._load("No longer verified" if r.certified_by else "Verified, so nothing retires it by itself")

    def end(self, r: Relation) -> None:
        self.sure(f"End {self.snapshot.sentence(r)}? Its history stays", lambda: self._end(r) and None)

    @work(exclusive=True, group="write")
    async def _end(self, r: Relation) -> None:
        """End a fact now, keeping its history.

        @param r (Relation): the fact.
        @return (None): nothing.
        """
        done, _ = await self.attempt(self.graph.relations.end(r.id))
        if done:
            self._load("Ended. h shows it with the history")

    @work(exclusive=True, group="write")
    async def _add(self) -> None:
        """Ask for a note and insert it."""
        note = await self.push_screen_wait(Note())
        if note:
            done, result = await self.attempt(self.graph.insert.text(note[0], source_id=note[1] or None))
            if done:
                saved = f"{count(len(result.entities), 'entity')} and {count(len(result.relations), 'fact')}"
                self._load(f"Saved {saved}")

    @work(exclusive=True, group="namespaces")
    async def _namespaces(self) -> None:
        """List the namespaces of the store to open one."""
        done, found = await self.attempt(self.graph.namespaces())
        if not done:
            return
        rows = [
            (n.namespace, clean(n.namespace), f"{count(n.entities, 'entity')}, {count(n.relations, 'fact')}")
            for n in found
        ]
        if not rows:
            return self.say("This store holds no graph yet")
        self.choose("Open a namespace", rows, self._switch_to)

    def _switch_to(self, name: str) -> None:
        """Open another namespace of the same store, starting over.

        @param name (str): the namespace.
        @return (None): nothing.
        """
        if name == self.graph.namespace:
            return
        self._settings = replace(self._settings, namespace=name, namespace_from=None)
        self._given |= {"namespace": name, "namespace_from": "off"}
        switched = build_graph(self._settings, store=self.graph.store)
        switched._telemetry = self.graph._telemetry
        self.opened.append(switched)
        self.graph, self.as_of, self.loaded = switched, None, None
        self.main = [type(view)(self) for view in self.main]
        self.views |= {view.name: view for view in self.main}
        self.stack, self._first = [self.main[0]], "history"
        self._quotes.clear()
        self.joined.clear()
        self.connect.choose()
        self._load(f"Opened {name}")


class StripApp(_Base):
    BINDINGS = [
        Binding("ctrl+g,enter", "settle", "Settle", priority=True),
        Binding("ctrl+c,q,escape", "quit", "Quit", priority=True),
    ]
    HEIGHT = 6

    def __init__(self, graph: SelfGraph, settings: GraphSettings, project: Path) -> None:
        super().__init__(graph, settings, project)
        self._fresh: list[str] = []
        self._seen_at: datetime | None = None

    def compose(self) -> ComposeResult:
        yield self.stage

    def on_mount(self) -> None:
        """Read the graph and start watching it."""
        self.stage.focus()
        self._poll()
        self.set_interval(_POLL_SECONDS, self._poll)

    def action_settle(self) -> None:
        self.exit("settle" if self.loaded and self.loaded.cases else "history")

    @work(exclusive=True, group="poll")
    async def _poll(self) -> None:
        """Read the graph at the start and after every write, noting what the last write added."""
        if self.loaded is None or await self._changed():
            try:
                found = await data.load(self.graph)
            except (SelfGraphError, OSError, RuntimeError):
                self.offline = True
            else:
                if self.loaded is not None and self.loaded.generation != found.generation:
                    before = {r.id for r in (*self.loaded.live, *self.loaded.preferences)}
                    self._fresh = [t for id, t in _held(found) if id not in before]
                    self._seen_at = datetime.now(timezone.utc)
                self.loaded = found
        self.stage.redraw()

    def _last(self) -> tuple[str, str]:
        """When something was last saved, and what."""
        assert self.loaded is not None
        now = datetime.now(timezone.utc)
        if self._fresh and self._seen_at:
            minutes = int((now - self._seen_at).total_seconds() // 60)
            more = f", and {len(self._fresh) - 1} more" if len(self._fresh) > 1 else ""
            return "saved just now" if minutes < 1 else f"saved {minutes} min ago", self._fresh[0] + more
        writes = data.history(self.loaded)
        return (f"last saved {day(writes[0].at)}", writes[0].title) if writes else ("nothing saved yet", "")

    def _paint(self, c: Canvas) -> None:
        """Draw the six lines.

        @param c (Canvas): the canvas.
        @return (None): nothing.
        """
        c.put(0, 0, "─" * c.width, "edge")
        c.put(3, 1, LOGO)
        x = c.put(6, 1, "SelfGraph", looks="b") + 2
        found = self.loaded
        if found is None:
            c.put(x, 1, "the store is not answering" if self.offline else "reading the graph", "muted")
            return
        need = len(found.cases)
        right = f"{need} {'needs' if need == 1 else 'need'} you" if need else "nothing to settle"
        c.right(c.width - 4, 1, right, "hot" if need else "muted", "b" if need else "")
        when, what = self._last()
        x = c.put(x, 1, when) + 2
        c.put(x, 1, clip(what, c.width - 6 - len(right) - x), "text")
        state = "the store is not answering" if self.offline else f"watching {clean(self.project.name)}"
        c.put(6, 2, clip(f"{count(len(found.live), 'fact')} true now, {state}", c.width - 26), "muted")
        c.right(c.width - 4, 2, "ctrl g to settle" if need else "ctrl g opens it", "muted")
        self._bars(c, found)

    def _bars(self, c: Canvas, found: Snapshot) -> None:
        """Draw when facts became true, a bar to a column, with the ones in conflict in orange."""
        days = sorted(on_day(begins(r)) for r in found.relations)
        if not days or c.height < 6:
            return
        first, reach, wide = days[0], max(1, (days[-1] - days[0]).days), c.width - 8
        torn = {on_day(begins(case.relations[0])) for case in found.cases}
        columns: dict[int, int] = {}
        for at in days:
            x = 3 + round((at - first).days / reach * wide)
            columns[x] = columns.get(x, 0) + 1
        hot = {3 + round((at - first).days / reach * wide) for at in torn}
        for x, size in columns.items():
            c.put(
                x,
                4,
                BARS[min(6, size - 1)],
                "orange" if x in hot else "ink" if x == 3 + wide and self._fresh else "muted",
            )
        month, free = first.replace(day=1), 0
        while month <= days[-1]:
            x = 3 + round(max(0, (month - first).days) / reach * wide)
            if x >= free and x + 3 < c.width - 8:
                free = c.put(x, 5, f"{month:%b}", "muted") + 1
            month = (month + timedelta(days=32)).replace(day=1)
        c.right(c.width - 4, 5, "now")


def _held(found: Snapshot) -> list[tuple[str, str]]:
    """Every current preference and fact as an id and its sentence.

    @param found (Snapshot): the loaded graph.
    @return (list[tuple[str, str]]): the ids and sentences.
    """
    facts = [(r.id, found.sentence(r)) for r in found.live]
    return [(p.id, data.likes_text(found, p)) for p in found.preferences] + facts


async def _run(settings: GraphSettings, strip: bool, given: Mapping[str, Any]) -> int:
    """Open the graph, so a store that fails prints its error as any command does, and run the app to its exit code."""
    graph = build_graph(settings)
    opened = [graph]
    try:
        await graph._reader()
        first = "history"
        if strip:
            watch = StripApp(graph, settings, Path.cwd())
            first = await watch.run_async(inline=True, inline_no_clear=False)
            if not first:
                return watch.return_code or 0
        app = GraphApp(graph, settings, Path.cwd(), first, given)
        opened = app.opened
        await app.run_async()
        return app.return_code or 0
    finally:
        for held in opened:
            await held.close()


def run_tui(settings: GraphSettings, strip: bool = False, given: Mapping[str, Any] | None = None) -> int:
    """Browse and repair a graph in the terminal (blocks). Requires selfgraph[tui].

    @param settings (GraphSettings): the backend settings.
    @param strip (bool): show six lines that watch the graph, to keep under an agent, instead of the full screen.
    @param given (Mapping[str, Any] | None): the settings given as flags, for an install run from the app.
    @return (int): the exit code, 1 when the app failed.
    """
    return asyncio.run(_run(check_settings(settings), strip, given or {}))
