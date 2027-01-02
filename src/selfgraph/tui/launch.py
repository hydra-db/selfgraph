from __future__ import annotations

import math
import time

from .._look import LOGO, Canvas

_NODES = ((0, 3), (3, 3), (0, 2), (1, 2), (2, 1), (3, 1), (0, 0), (3, 0))
_NAME = "SelfGraph"
_GATHER, _MARK, _FOLD = 0.86, 0.6, 0.34
_ROW, _STAY, _LIGHT = 0.036, 0.42, 0.36
_LIT = ((0, 64), (1, 128), (0, 4), (0, 32), (1, 16), (1, 2), (0, 1), (1, 8))
_GAP = 14


def _scatter(i: int) -> float:
    """A fixed number from 0 to 1 for each dot, so the launch looks the same every time.

    @param i (int): its number.
    @return (float): the number.
    """
    at = math.sin(i * 127.1 + 311.7) * 43758.5453
    return at - math.floor(at)


def logo(c: Canvas, share: float) -> None:
    """Draw the small mark with its dots lit from the bottom up, a share of them in ink."""
    c.put(3, 1, LOGO, "ink" if share >= 1 else "track")
    lit = [0, 0]
    for column, bit in _LIT[: round(share * len(_LIT))] if share < 1 else ():
        lit[column] |= bit & (ord(LOGO[column]) - 0x2800)
    for column, bits in enumerate(lit):
        if bits:
            c.put(3 + column, 1, chr(0x2800 + bits))


class Launch:
    def __init__(self) -> None:
        self._start = time.monotonic()
        self._ready: float | None = None
        self.climbing: float | None = None
        self.rows = 0

    def ready(self) -> None:
        """The graph is read, so the mark can fold once it is whole."""
        if self._ready is None:
            self._ready = max(time.monotonic(), self._start + _GATHER + _MARK)

    def climb(self) -> None:
        self.climbing = time.monotonic()

    @property
    def opening(self) -> bool:
        return self.climbing is None

    @property
    def done(self) -> bool:
        if self.climbing is None:
            return False
        return time.monotonic() - self.climbing > self.rows * _ROW + _STAY + _LIGHT

    def draw(self, c: Canvas, to: tuple[int, int]) -> None:
        """Draw loose dots that gather into the mark, then the mark falling into the dot the history grows from.

        @param c (Canvas): the canvas.
        @param to (tuple[int, int]): the cell it falls to.
        @return (None): nothing.
        """
        now = time.monotonic()
        spent = now - self._start
        fold = 0.0 if self._ready is None else max(0.0, (now - self._ready) / _FOLD)
        if fold >= 1:
            self.climb()
        left, top = (c.width // 2 - 4) * 2, (c.height // 2 - 3) * 4
        dots = []
        for i in range(len(_NODES) * 16):
            node, j = divmod(i, 16)
            home = left + _NODES[node][0] * 4 + j % 4, top + _NODES[node][1] * 4 + j // 4
            start = 6 + _scatter(i) * (c.width * 2 - 12), 4 + _scatter(i + 500) * (c.height * 4 - 12)
            if spent < 0.25 and i % 5 > spent * 20:
                continue
            flown = max(0.0, min(1.0, (spent - 0.2 - node * 0.03) / 0.4))
            near = 1 - (1 - flown) ** 3
            x, y = (a + (b - a) * near for a, b in zip(start, home, strict=True))
            gone = max(0.0, min(1.0, fold * 1.5 - j / 32)) ** 2
            x, y = x + (to[0] * 2 - x) * gone, y + (to[1] * 4 + 1 - y) * gone
            dots.append((flown > 0.45, round(x), round(y)))
        for whole, x, y in sorted(dots):
            c.dot(x, y, "ink" if whole else "line")
        if not fold:
            c.put(c.width // 2 - 4, c.height // 2 + 3, _NAME[: max(0, round((spent - _GATHER) / 0.25 * 9))], looks="b")

    def mask(self, c: Canvas, rows: list[tuple[int, int]], opened: tuple[int, int, int], held: dict[int, int]) -> None:
        """Hide what the climbing dot has not reached yet from a finished history.

        @param c (Canvas): the canvas with the history on it.
        @param rows (list[tuple[int, int]]): each row's line and write number, from the top.
        @param opened (tuple[int, int, int]): the first line, the dot's line, and the last line of the open write.
        @param held (dict[int, int]): the facts of each row's write, by its line.
        @return (None): nothing.
        """
        first, dot, last = opened
        bottom, top = max(y for y, _ in rows), min(y for y, _ in rows)
        self.rows = bottom - top + 1
        spent = time.monotonic() - (self.climbing or 0.0)
        below = (bottom - dot) * _ROW
        climbed = spent if spent < below else max(below, spent - _STAY)
        tip = max(top - 1, bottom - int(climbed / _ROW))
        unfold = 1.0 if tip < dot else max(0.0, min(1.0, (spent - below) / 0.2))
        lit = max(0.0, min(1.0, (spent - self.rows * _ROW - _STAY) / _LIGHT))
        for y in range(3, c.height - 3):
            inside = first <= y <= last
            reach = dot + (last - dot) * unfold
            shown = 1.0
            if inside:
                shown = float(unfold > 0 and y <= reach)
            elif y >= tip:
                shown = min(1.0, (climbed / _ROW - (bottom - y) + 1) * 0.4)
            start = 0 if y < tip and not (inside and shown) else _GAP + round(shown * (c.width - _GAP))
            for x in range(start, c.width):
                if cell := c.at(x, y):
                    cell.char, cell.fg, cell.looks = " ", "ink", ""
            if inside and not shown:
                for x in range(c.width):
                    if cell := c.at(x, y):
                        cell.bg = "surface"
            elif y < tip:
                c.put(4, y, " ")
        if tip >= top:
            c.put(4, tip, "◉")
        if lit < 1:
            c.fill(0, 1, c.width, 2, "surface")
            c.put(6, 1, _NAME, "muted", "b")
            c.put(6, 2, "opening", "muted")
            facts = sum(size for y, size in held.items() if y >= tip)
            c.right(c.width - 4, 2, f"{facts:,} {'fact' if facts == 1 else 'facts'}", "muted")
        logo(c, lit)
