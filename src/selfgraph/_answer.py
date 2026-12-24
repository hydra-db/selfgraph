from __future__ import annotations

import json
import os
import shlex
import shutil
import sys
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from ._human import paint
from .errors import HINTS, ErrorCode

PROG = "selfgraph"
AGENTS = ("AI_AGENT", "CLAUDECODE", "CODEX_CI", "CODEX_SANDBOX", "CURSOR_AGENT", "GEMINI_CLI", "OPENCODE")
HOT, COOL = "\x01", "\x02"
_ORANGE, _DIM, _OFF = "\x1b[38;5;166m", "\x1b[2m", "\x1b[0m"
_ROWS = frozenset({"items", "facts", "hits", "neighbors", "namespaces", "sources", "files", "reached", "unused"})
_FRAMES, _SECONDS = 26, 0.55


def by_agent(env: Mapping[str, str]) -> bool:
    """Whether a coding agent runs this command, which its environment tells even when it has a terminal."""
    return any(env.get(key) for key in AGENTS)


def person() -> bool:
    """Whether someone is reading what this prints."""
    return sys.stdout.isatty() and not by_agent(os.environ)


def cmd(*args: str) -> str:
    """A command line that runs as printed."""
    return shlex.join([PROG, *args])


def dump(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str)


def tokens(value: Any) -> int:
    """About how many tokens a value costs an agent to read, at four characters each."""
    return -(-len(value if isinstance(value, str) else dump(value)) // 4)


def prune(value: Any, top: bool = True) -> Any:
    """Drop nulls and empty values, which cost tokens and say nothing, but keep an empty list of results.

    @param value (Any): plain JSON data.
    @param top (bool): this is the whole result, not something inside it.
    @return (Any): the data without them.
    """
    if isinstance(value, dict):
        kept = {k: v if v == [] else prune(v, False) for k, v in value.items()}
        return {k: v for k, v in kept.items() if v not in (None, {}, "") and (v != [] or top)}
    return [prune(v, False) for v in value] if isinstance(value, list) else value


class Fail(Exception):
    def __init__(
        self,
        code: ErrorCode,
        message: str,
        *,
        fix: str | None = None,
        field: str | None = None,
        hint: str | None = None,
        retryable: bool = False,
        exit: int = 2,
        **extra: Any,
    ) -> None:
        """A failure that says what to run next.

        @param code (ErrorCode): the code.
        @param message (str): what happened.
        @param fix (str | None): a command that runs as printed and never deletes.
        @param field (str | None): the argument at fault.
        @param hint (str | None): the code's hint as another surface words it, or None for the code's own.
        @param retryable (bool): the same command can succeed later.
        @param exit (int): the exit code, 2 when the command has to change and 1 when it ran and failed.
        @param extra (Any): choices, a preview, or confirm, a command that goes ahead with a delete.
        """
        super().__init__(message)
        self.exit = exit
        body = {
            "code": code,
            "message": message,
            "field": field,
            "hint": hint or HINTS[code],
            "retryable": retryable,
            "fix": fix,
        }
        self.body = {k: v for k, v in {**body, **extra}.items() if v is not None}


@dataclass
class Answer:
    data: Any
    text: str = ""
    next: list[tuple[str, str]] = field(default_factory=list)
    more: dict[str, Any] | None = None
    history: tuple[list[datetime], list[datetime], int] | None = None


def _ids(data: Any) -> list[str]:
    """Every id in a result, in order."""
    if isinstance(data, list):
        return [id for row in data for id in _ids(row)]
    if not isinstance(data, dict):
        return []
    own = [data["id"]] if isinstance(data.get("id"), str) else []
    return own + [id for value in data.values() for id in _ids(value)]


def pick(data: Any, fields: Sequence[str]) -> Any:
    """Keep only some fields of each row of a result.

    @param data (Any): the result.
    @param fields (Sequence[str]): the fields to keep.
    @return (Any): the result with only them.
    """
    if isinstance(data, dict) and not set(fields) & set(data):
        lists = [k for k, v in data.items() if isinstance(v, list) and (isinstance(v[0], dict) if v else k in _ROWS)]
        if key := next((k for k in lists if data[k]), lists[-1] if lists else None):
            return {key: pick(data[key], fields)}
    rows = data if isinstance(data, list) else [data]
    if not rows or not isinstance(rows[0], dict):
        return data
    known = {k for row in rows for k in row}
    if missing := [name for name in fields if name not in known]:
        raise Fail("unknown_key", f"no field {missing[0]!r} in this result", field="fields", choices=sorted(known))
    kept = [{k: row[k] for k in fields if k in row} for row in rows]
    return kept if isinstance(data, list) else kept[0]


@dataclass
class Voice:
    """How one command prints what it found and what went wrong."""

    json: bool
    json_errors: bool
    color: bool
    error_color: bool
    quiet: bool = False
    fields: list[str] | None = None
    keep: list[str] = field(default_factory=list)
    own: frozenset[str] | None = None

    def line(self, run: str) -> str:
        """Give a suggested command the connection flags of this one, and --json where its answer needs it.

        @param run (str): the command.
        @return (str): the command to print.
        """
        words = shlex.split(run)[1:]
        if not words:
            return run
        extra = [] if words[0] == "help" or (self.keep and self.keep[0] in words) else list(self.keep)
        speaks = self.own is not None and words[0] in self.own
        if self.json and not speaks and not {"--json", "--fields"} & set(words) and words[0] != "install":
            extra.append("--json")
        cut = words.index("--") if "--" in words else len(words)
        return cmd(*words[:cut], *extra, *words[cut:])

    def show(self, command: str, answer: Answer, code: int = 0, warnings: Sequence[str] = ()) -> None:
        """Print a result on stdout: one JSON object, or text with the commands that make sense next.

        @param command (str): the command that ran.
        @param answer (Answer): what it found.
        @param code (int): the exit code.
        @param warnings (Sequence[str]): what the library warned about.
        @return (None): nothing.
        """
        following = [(why, self.line(run)) for why, run in answer.next]
        if not self.json:
            if self.quiet:
                print("\n".join(_ids(answer.data)), end="\n" if _ids(answer.data) else "", flush=True)
                return
            if answer.history:
                play(*answer.history, color=self.color)
            print(self.paint(answer.text).rstrip())
            wide = max((len(run) for _, run in following), default=0)
            if following:
                print(
                    "\n" + "\n".join(f"  {one_line(run):<{wide}}  {self.dim(one_line(why))}" for why, run in following)
                )
            sys.stdout.flush()
            return
        body: dict[str, Any] = {"ok": code == 0, "command": command}
        body["data"] = pick(answer.data, self.fields) if self.fields else answer.data
        if answer.more:
            body["more"] = {**answer.more, "run": self.line(answer.more["run"])}
        if warnings:
            body["warnings"] = list(warnings)
        if following:
            body["next"] = [{"why": why, "run": run} for why, run in following]
        print(dump(body), flush=True)

    def fail(self, command: str, error: Fail) -> int:
        """Print a failure on stderr: one JSON object, or its code, message, field, choices, hint, and fix.

        @param command (str): the command that failed.
        @param error (Fail): the failure.
        @return (int): the exit code.
        """
        body = {k: self.line(v) if k in ("fix", "confirm") else v for k, v in error.body.items()}
        if self.json_errors:
            print(dump({"ok": False, "command": command, "error": body}), file=sys.stderr)
            return error.exit
        preview: dict[str, Any] = error.body.get("preview", {})
        said = _printable(body["message"], "")
        lines = [paint(f"error[{body['code']}]", "error", self.error_color) + f": {said}"]
        lines += [f"  {one_line(line)}" for line in preview.get("lines", [])]
        if field := body.get("field"):
            lines.append(f"  field: {field}")
        if choices := body.get("choices"):
            names = (one_line(c["name"] if isinstance(c, dict) else c) for c in choices)
            lines.append("  choose from " + ", ".join(names))
        if hint := body.get("hint"):
            lines.append("  " + (f"{_DIM}{hint}{_OFF}" if self.error_color else hint))
        if run := body.get("fix") or body.get("confirm"):
            lines.append(f"\n  {one_line(run)}")
        print("\n".join(lines), file=sys.stderr)
        return error.exit

    def dim(self, text: str) -> str:
        return f"{_DIM}{text}{_OFF}" if self.color else text

    def paint(self, text: str) -> str:
        """Turn the marks around a conflict into orange, which marks nothing else, and drop control characters."""
        text = _printable(text, HOT + COOL)
        return text.replace(HOT, _ORANGE if self.color else "").replace(COOL, _OFF if self.color else "")


def _printable(text: str, also: str) -> str:
    return "".join(c for c in text if c.isprintable() or c == "\n" or c in also)


def one_line(text: object) -> str:
    """Stored text as one line, without the control characters that could move the cursor or fake a line."""
    return _printable(" ".join(str(text).splitlines()), "")


def moves(env: Mapping[str, str]) -> bool:
    """Whether the history line may move: someone is watching a terminal that can redraw a line."""
    return person() and env.get("SELFGRAPH_MOTION") != "off" and env.get("TERM") != "dumb" and not env.get("CI")


def timeline(facts: Sequence[datetime], clashes: Sequence[datetime], width: int, head: int | None, color: bool) -> str:
    """Draw when facts became true as dots on a line, with an orange one where a conflict is still open.

    @param facts (Sequence[datetime]): when each fact became true.
    @param clashes (Sequence[datetime]): when each open conflict began.
    @param width (int): the cells to draw in.
    @param head (int | None): how far the line has been drawn, or None for all of it.
    @param color (bool): use color.
    @return (str): the line.
    """
    first = min(facts)
    span = (max(facts) - first).total_seconds() or 1
    dots, hot = ({round((d - first).total_seconds() / span * (width - 1)) for d in at} for at in (facts, clashes))
    end = width - 1 if head is None else head
    out = ""
    for x in range(end + 1):
        if x in hot:
            out += f"{_ORANGE}●{_OFF}" if color else "●"
        elif x == end and head is not None:
            out += "●"
        elif x in dots:
            out += "•"
        else:
            out += f"{_DIM}─{_OFF}" if color else "─"
    return out


def play(facts: Sequence[datetime], clashes: Sequence[datetime], total: int, color: bool) -> None:
    """Draw the graph's history on one line in about half a second, or at once where nothing may move.

    @param facts (Sequence[datetime]): when each fact became true.
    @param clashes (Sequence[datetime]): when each open conflict began.
    @param total (int): how many facts there are, dated or not.
    @param color (bool): use color.
    @return (None): nothing.
    """
    said = f"{total:,} fact{'s' * (total != 1)}"
    width = min(48, shutil.get_terminal_size().columns - 20)
    if not facts or width < 16:
        print(f"  {said}")
        return
    first = min(facts)
    span = (max(facts) - first).total_seconds() or 1
    done = f"  {timeline(facts, clashes, width, None, color)}  {said}"
    if not moves(os.environ):
        print(done)
        return
    try:
        sys.stdout.write("\x1b[?25l")
        for i in range(_FRAMES):
            t = 1 - (1 - i / (_FRAMES - 1)) ** 2
            seen = sum((d - first).total_seconds() / span <= t for d in facts)
            drawn = timeline(facts, clashes, width, round(t * (width - 1)), color)
            sys.stdout.write(f"\r  {drawn}  {seen:,}\x1b[K")
            sys.stdout.flush()
            time.sleep(_SECONDS / _FRAMES)
        sys.stdout.write(f"\r{done}\x1b[K\n")
    finally:
        sys.stdout.write("\x1b[?25h")
        sys.stdout.flush()
