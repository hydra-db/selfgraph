from __future__ import annotations

import unicodedata
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from functools import lru_cache
from itertools import pairwise
from typing import Any

Point = tuple[int, int]
Part = tuple[str, str] | tuple[str, str, str]

_PEOPLE, _SYSTEMS, _TROUBLE = "people", "systems", "trouble"
_KINDS = {
    "code": "File Module Class Method Function Exception Algorithm Command Interface Variable",
    "decisions": "Decision Feature Setting Review Style Policy Requirement Concept",
    _TROUBLE: "Issue Incident Bug Risk",
    _SYSTEMS: "System Tool Host Runtime Project Service Library Repository Product",
    _PEOPLE: "Person Team Customer Organization Company Role",
}
_KIND_OF = {type: kind for kind, types in _KINDS.items() for type in types.split()}

LIGHT = {
    "surface": "#f3f3f2",
    "white": "#ffffff",
    "edge": "#d8d8d6",
    "track": "#c4c4c0",
    "line": "#a5a5a0",
    "faint": "#8d8d88",
    "muted": "#626260",
    "text": "#3d3d3b",
    "ink": "#20201f",
    "hot": "#a1441c",
    "orange": "#ff5719",
    "leaf": "#12624f",
    "people": "#9a6212",
    "systems": "#0d7a66",
    "trouble": "#c2417a",
    "code": "#2f6bdb",
    "decisions": "#8b3d86",
}
DARK = {
    "surface": "#1c1c1a",
    "white": "#323230",
    "edge": "#4a4a47",
    "track": "#565652",
    "line": "#7d7d79",
    "faint": "#8d8d88",
    "muted": "#a5a5a2",
    "text": "#d8d8d6",
    "ink": "#f3f3f2",
    "hot": "#ff8551",
    "orange": "#ff5719",
    "leaf": "#6fc0a6",
    "people": "#d79a45",
    "systems": "#4fb59c",
    "trouble": "#ec7ba8",
    "code": "#7ea6f5",
    "decisions": "#cf8fca",
}
SHELL = {
    "surface": "",
    "white": "",
    "edge": "#8d8d88",
    "track": "#9a9a95",
    "line": "#8d8d88",
    "faint": "#8d8d88",
    "muted": "#80807b",
    "text": "",
    "ink": "",
    "hot": "#cf5426",
    "orange": "#f0561d",
    "leaf": "#2f8a70",
    "people": "#b07a28",
    "systems": "#1f8f78",
    "trouble": "#cf5188",
    "code": "#4a80e6",
    "decisions": "#a45a9f",
}

_ARMS = {
    "ud": "│",
    "lr": "─",
    "u": "╵",
    "d": "╷",
    "r": "╶",
    "l": "╴",
    "dr": "╭",
    "dl": "╮",
    "ur": "╰",
    "ul": "╯",
    "udr": "├",
    "udl": "┤",
    "dlr": "┬",
    "ulr": "┴",
    "udlr": "┼",
}
_BAYER = ((0, 48, 12, 60, 3, 51, 15, 63), (32, 16, 44, 28, 35, 19, 47, 31))
_BAYER += ((8, 56, 4, 52, 11, 59, 7, 55), (40, 24, 36, 20, 43, 27, 39, 23))
_DOTS = ((1, 8), (2, 16), (4, 32), (64, 128))
_SGR = {"b": "1", "i": "3", "u": "4", "s": "9"}
BARS = "▁▂▃▄▅▆▇"
LOGO = "\u2865\u289a"


@lru_cache(maxsize=4096)
def cell(char: str) -> int:
    """How many terminal cells a character takes: 0 for a combining mark, 2 for a wide character, else 1."""
    if unicodedata.category(char) in ("Mn", "Me", "Cf", "Cc"):
        return 0
    return 2 if unicodedata.east_asian_width(char) in "WF" else 1


def cells(text: str) -> int:
    return len(text) if text.isascii() else sum(map(cell, text))


def clip(text: str, width: int) -> str:
    """Cut text to a number of terminal cells, ending a cut one with an ellipsis."""
    if cells(text) <= width:
        return text
    out, used = "", 0
    for char in text:
        used += cell(char)
        if used >= width:
            break
        out += char
    return out.rstrip() + "…" if width > 0 else ""


def wrap(text: str, width: int, most: int) -> list[str]:
    """Break text at spaces into lines of a width, cutting what does not fit in the most lines allowed."""
    lines: list[str] = []
    words = text.split()
    while words and len(lines) < most:
        line = words.pop(0)
        while words and cells(line) + 1 + cells(words[0]) <= width:
            line += " " + words.pop(0)
        lines.append(clip(line, width))
    if words and lines:
        lines[-1] = clip(lines[-1] + " " + " ".join(words), width)
    return lines


def count(n: int, noun: str) -> str:
    """Count a noun, such as "1 fact" or "2 entities"."""
    plural = noun[:-1] + "ies" if noun.endswith("y") else noun + ("es" if noun.endswith(("ss", "ch")) else "s")
    return f"{n:,} {noun if n == 1 else plural}"


def kind_ink(type: str | None) -> str:
    """The color Studio gives a type's family, or ink for a type it does not know."""
    return _KIND_OF.get(type or "", "ink")


def mix(a: str, b: str, share: float) -> str:
    """Blend two hex colors, from the first at 0 to the second at 1."""
    pairs = ((int(a[i : i + 2], 16), int(b[i : i + 2], 16)) for i in (1, 3, 5))
    return "#" + "".join(f"{round(x + (y - x) * share):02x}" for x, y in pairs)


@dataclass(slots=True)
class Cell:
    char: str = " "
    fg: str = "ink"
    bg: str = "surface"
    looks: str = ""


class Canvas:
    def __init__(self, width: int, height: int, palette: Mapping[str, str]) -> None:
        self.width, self.height, self.palette = width, height, palette
        self.rows = [[Cell() for _ in range(width)] for _ in range(height)]
        self._arms: dict[Point, set[str]] = {}
        self._braille: dict[Point, int] = {}

    def at(self, x: int, y: int) -> Cell | None:
        return self.rows[y][x] if 0 <= y < self.height and 0 <= x < self.width else None

    def put(self, x: int, y: int, text: str, fg: str = "ink", looks: str = "", bg: str = "") -> int:
        """Write text at a cell and return the cell after it, dropping what falls outside.

        @param x (int): the first column.
        @param y (int): the row.
        @param text (str): the text.
        @param fg (str): a palette name or a hex color.
        @param looks (str): any of b, i, u, and s, for bold, italic, underline, and strikethrough.
        @param bg (str): a palette name for the ground, or "" to keep the cell's.
        @return (int): the column after the text.
        """
        for char in text:
            size = cell(char)
            if size and (first := self.at(x, y)) and x + size <= self.width:
                self._arms.pop((x, y), None)
                first.char, first.fg, first.looks, first.bg = char, fg, looks, bg or first.bg
                if size == 2:
                    rest = self.rows[y][x + 1]
                    rest.char, rest.fg, rest.looks, rest.bg = "", fg, looks, bg or rest.bg
            x += size
        return x

    def rich(self, x: int, y: int, *parts: Part) -> int:
        """Write several pieces of text in a row, each with its color and looks, and return the column after them."""
        for part in parts:
            x = self.put(x, y, *part)
        return x

    def right(self, x: int, y: int, text: str, fg: str = "ink", looks: str = "") -> int:
        """Write text so it ends at a column, and return the column it starts at."""
        start = x - cells(text) + 1
        self.put(start, y, text, fg, looks)
        return start

    def fill(self, x: int, y: int, width: int, height: int, bg: str) -> None:
        for row in self.rows[max(0, y) : max(0, y + height)]:
            for c in row[max(0, x) : max(0, x + width)]:
                c.char, c.bg, c.looks = " ", bg, ""

    def wire(self, points: Sequence[Point], fg: str = "line", upto: int | None = None, over: bool = False) -> None:
        """Draw a thin line through cells, joining the lines it meets and rounding its corners.

        @param points (Sequence[Point]): the corners, each in the row or the column of the one before.
        @param fg (str): a palette name or a hex color.
        @param upto (int | None): draw only the first cells, for a line that grows.
        @param over (bool): replace the lines it meets rather than join them.
        @return (None): nothing.
        """
        path = trace(points)[:upto]
        for i, (x, y) in enumerate(path):
            if (c := self.at(x, y)) is None:
                continue
            arms = set() if over else self._arms.get((x, y), set())
            for a, b in ((x_, y_) for x_, y_ in (*path[max(0, i - 1) : i], *path[i + 1 : i + 2])):
                arms = arms | {"u" if b < y else "d" if b > y else "r" if a > x else "l"}
            self._arms[x, y] = arms
            c.char, c.fg, c.looks = _ARMS.get("".join(s for s in "udlr" if s in arms), "─"), fg, ""

    def box(self, x: int, y: int, width: int, height: int, fg: str) -> None:
        """Draw a rounded box.

        @param x (int): the column.
        @param y (int): the row.
        @param width (int): the width in cells.
        @param height (int): the height in cells.
        @param fg (str): a palette name.
        @return (None): nothing.
        """
        right, bottom = x + width - 1, y + height - 1
        self.wire([(x, y), (right, y), (right, bottom), (x, bottom), (x, y)], fg)

    def dot(self, x: int, y: int, fg: str) -> None:
        """Set one braille dot, on a grid of two columns and four rows to a cell."""
        if c := self.at(x >> 1, y >> 2):
            bits = self._braille[x >> 1, y >> 2] = self._braille.get((x >> 1, y >> 2), 0) | _DOTS[y & 3][x & 1]
            c.char, c.fg = chr(0x2800 + bits), fg

    def meter(self, x: int, y: int, width: int, share: float, fg: str = "muted") -> None:
        """Draw Studio's dithered meter one row high, lit for a share of its width."""
        columns = width * 2
        lit = min(columns, max(1, round(share * columns))) if share > 0 else 0
        for column in range(columns):
            level = 0.42 + 0.38 * (column / (lit - 1) if lit > 1 else 1)
            for row in range(4):
                if column < lit and (column == lit - 1 or _BAYER[row][column & 7] < level * 64):
                    self.dot(x * 2 + column, y * 4 + row, fg)
            if column % 2 == 0 and column >= lit:
                self.dot(x * 2 + column, y * 4 + 3, "track")

    def color(self, name: str) -> str:
        return name if name.startswith("#") else self.palette[name]

    def runs(self, y: int) -> Iterable[tuple[str, str, str, str]]:
        """Read one row as runs of the same style: the text, its hex color, its hex ground, and its looks."""
        text, style = "", ("", "", "")
        for c in self.rows[y]:
            here = (self.color(c.fg), self.color(c.bg), c.looks)
            if here != style and text:
                yield text, *style
                text = ""
            text, style = text + c.char, here
        if text:
            yield text, *style

    def text(self) -> str:
        """The drawing without color, with no trailing spaces."""
        return "\n".join("".join(c.char for c in row).rstrip() for row in self.rows)

    def ansi(self, color: bool = True, truecolor: bool = True) -> str:
        """The drawing for a terminal, on the terminal's own ground.

        @param color (bool): use color and looks.
        @param truecolor (bool): write 24-bit colors, else the nearest of the 256.
        @return (str): the lines.
        """
        if not color:
            return self.text()
        lines = []
        for y in range(self.height):
            line = ""
            for text, fg, _, looks in self.runs(y):
                codes = [_SGR[look] for look in looks] + ([_ink(fg, truecolor)] if fg else [])
                line += f"\x1b[{';'.join(codes)}m{text}\x1b[0m" if codes and text.strip() else text
            lines.append(line.rstrip())
        return "\n".join(lines)


def _ink(fg: str, truecolor: bool) -> str:
    """The SGR code for a hex color, exact or the nearest in the 256-color cube."""
    r, g, b = (int(fg[i : i + 2], 16) for i in (1, 3, 5))
    if truecolor:
        return f"38;2;{r};{g};{b}"
    if max(r, g, b) - min(r, g, b) < 12:
        return f"38;5;{232 + min(23, max(0, round((r - 8) / 10)))}"
    level = [0 if v < 48 else 1 if v < 115 else (v - 35) // 40 for v in (r, g, b)]
    return f"38;5;{16 + 36 * level[0] + 6 * level[1] + level[2]}"


def trace(points: Sequence[Point]) -> list[Point]:
    """Every cell a line through these corners passes, in order."""
    path = list(points[:1])
    for (x, y), (to_x, to_y) in pairwise(points):
        while (x, y) != (to_x, to_y):
            x, y = (x + (1 if to_x > x else -1), y) if x != to_x else (x, y + (1 if to_y > y else -1))
            path.append((x, y))
    return path


def span(canvas: Canvas, x0: int, x1: int, y: int, name: str, **o: Any) -> None:
    """Draw how long one fact held, as a line from its start to its end with the name on it.

    @param canvas (Canvas): the canvas.
    @param x0 (int): the column it starts at.
    @param x1 (int): the column after its last.
    @param y (int): the row.
    @param name (str): the value it held.
    @param o (Any): line and fg colors, looks, ended, and hot_from, the column after which it is in conflict.
    @return (None): nothing.
    """
    x1 = max(x1, x0 + 2)
    canvas.wire([(x0, y), (x1 - 1, y)], o["line"])
    if hot := o.get("hot_from"):
        canvas.wire([(max(x0, min(hot, x1 - 1)), y), (x1 - 1, y)], "orange")
    canvas.put(x0, y, "├", o["line"])
    if o.get("ended"):
        canvas.put(x1 - 1, y, "┤", o["line"])
    room = x1 - x0 - 3 - bool(o.get("ended"))
    if room >= 3:
        canvas.put(x0 + 1, y, f" {clip(name, room)} ", o["fg"], o.get("looks", ""))
