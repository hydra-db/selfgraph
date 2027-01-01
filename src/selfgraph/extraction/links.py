from __future__ import annotations

import json
import re
from collections.abc import Iterator

from .. import _serde
from .._marks import MARK_CLASS
from .._unicode import ALNUM_CLASS, WORD_CLASS, LazyPattern, lower, upper
from .chunking import _FENCE, _FENCE_END, _HEADING, _LIST

_BREAK = re.compile(
    r"(?ais) {0,3}(?:([-_*])(?: *\1){2,} *|(?:<!--|%%|</?(?:address|article|aside|base|basefont|blockquote|body|dd|"
    r"caption|center|col|colgroup|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|"
    r"h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|pre|"
    r"script|search|section|style|summary|table|tbody|td|textarea|tfoot|th|thead|title|tr|track|ul)(?=[ />]|$)).*)"
)
_DEEP = re.compile(r" {4,}" + _FENCE.pattern)
_QUOTE = re.compile(r" {0,3}> ?")
_ITEM = re.compile(_QUOTE.pattern + "| *" + _LIST.pattern + r"(?: {1,4}(?=[^ ])| |$)")
_LINK = re.compile(r"(?<![\\!])\[\[([^\[\]\n\x00]+)\]\]")
_INLINE = re.compile(_LINK.pattern + r"|(?<![\\`])(`+)")
_MARKER = re.compile(_INLINE.pattern + r"|(?<!\\)(?:<!--.*?-->|%%.*?%%|(<!--|%%).*$)")
_BOUNDARY = LazyPattern(
    rf"(?<=[.!?])(?<!(?<![{WORD_CLASS}])(?ai:Dr|Mr|Ms)\.)(?<!(?<![{WORD_CLASS}])(?ai:Mrs)\.)(?<!(?<![{WORD_CLASS}])(?ai:Prof)\.)\s+"
)
_TYPED = LazyPattern(rf"\s*([{ALNUM_CLASS}][{WORD_CLASS}{MARK_CLASS}]*)\s+")


def _visible(row: str, end: str | None = None, section: str = "") -> tuple[str, str]:
    """Mask inline code per block or comments per row. @param row (str): input. @param end (str | None): comment.
    @param section (str): export heading. @return (tuple): line and open comment."""
    if not end and row.startswith("- "):
        bare = section == "## Links" and re.fullmatch(r"- \S+ [^\s\[]+:\S+ (\{.*\})", row, re.S)
        prop = section == "## Properties" and any(_serialized(row[m.end() :]) for m in re.finditer(": ", row))
        if prop or (bare and _serialized(bare[1])):
            return "- ".ljust(len(row), "."), ""
        if section == "## Links" and "]] " in row and _serialized(row.partition("]] ")[2]):
            return row, ""
    text = (end or "") + row
    pattern = _INLINE if end is None else _MARKER
    previous, closes = {}, {}
    for run in re.finditer("`+", text):
        size = len(run[0])
        if size in previous:
            closes[previous[size]] = run.end()
        previous[size] = run.start()
    pieces, opened, pos, start = [], "", 0, 0
    while token := pattern.search(text, pos):
        pos = closes.get(token.start(), token.end())
        if token[1] or (token[2] and (end is not None or token.start() not in closes)):
            continue
        opened = "" if token[2] else token[3] or ""
        pieces.extend((text[start : token.start()], ("\x00" if token[2] else " ") * (pos - token.start())))
        start = pos
    return ("".join(pieces) + text[start:])[len(end or "") :], opened


def _serialized(value: str) -> bool:
    """Check exported data. @param value (str): property JSON. @return (bool): whether it parsed."""
    try:
        json.loads(value, parse_constant=_serde._reject_json_constant)
        return True
    except (ValueError, RecursionError):
        return False


def _body(rows: list[str], first: int, exported: bool) -> list[tuple[int, str, bool]]:
    """Group Markdown blocks. Deep fences own their padding. Indented code ends only on dedent.
    @param rows (list): lines. @param first (int): start. @param exported (bool): export. @return (list): blocks."""
    body, block, parents, paragraph = [], [], [], False
    fence = comment = section = ""
    start = offset = sum(len(row) + 1 for row in rows[:first])
    for i, row in enumerate([*rows[first:], ""], first):
        here, offset = offset, offset + len(row) + 1
        following = rows[i + 1].rstrip() if i + 1 < len(rows) else ""
        if not comment or not paragraph or not row.rstrip().strip(" >\t"):
            line, depth, pos = row.removesuffix("\r").expandtabs(4), 0, 0
            for indent in parents:
                prefix = indent or ((quote := _QUOTE.match(line, pos)) and quote[0])
                if not prefix or line.rstrip()[pos : pos + len(prefix)].ljust(len(prefix)) != prefix:
                    break
                pos += len(prefix)
                depth += 1
            pad = len(fence) - len(fence.lstrip())
            if fence and depth == len(parents) and (line.startswith(fence[:pad], pos) or not line[pos:].strip()):
                if (close := _FENCE_END.fullmatch(line, pos + pad)) and close[1].startswith(fence[pad:] or fence):
                    fence, paragraph = "", bool(pad)
                continue
            matched, line = parents[:depth], "" if comment else line[pos:]
            underline = paragraph and depth == len(parents) and re.fullmatch(r" {0,3}(?:=+|-+) *", line)
            while not underline and not _BREAK.fullmatch(line) and (prefix := _ITEM.match(line)):
                paragraph = False
                matched.append("" if ">" in prefix[0] else " " * (len(prefix[0]) + (not prefix[0].endswith(" "))))
                line = line[prefix.end() :]
            if len(matched) > depth and not line.strip() and re.sub(r"[ \t]", "", following) == ">" * row.count(">"):
                matched.pop()
            deep = _DEEP.match(line) if paragraph else re.match(r" {4}", line.rstrip())
            fence = mark[1] if (mark := _FENCE.match(line)) else deep[0] if deep else ""
            boundary = fence or underline or _BREAK.fullmatch(line) or _HEADING.fullmatch(line) or not line.strip()
            parents = parents if paragraph and not boundary else matched
            paragraph = not boundary
        if not fence and (section or comment or "<!--" in row or "%%" in row):
            row, comment = _visible(row, comment, section)
        heading = _HEADING.fullmatch(row)
        continuation = parents and (not following or following.startswith(("  ", "\t")))
        split = _BREAK.fullmatch(row) or (_LIST.match(row.lstrip()) if row.strip() else not continuation)
        if block and (heading or fence or i == len(rows) or split):
            body.append((start, "\n".join(block), section == "## Links"))
            block = []
        if heading:
            section = row if exported else ""
            body.append((here, row, False))
        elif not fence and (block or row.strip()):
            start = start if block else here
            block.append(row)
    return body


def _quotes(body: list[tuple[int, str, bool]]) -> Iterator[tuple[int, str, bool]]:
    """Split prose at sentence boundaries. @param body (list): blocks. @return (Iterator): quotes."""
    for offset, block, outgoing in body:
        if "[[" not in block:
            continue
        row = (_visible(block)[0] if "`" in block else block).lstrip()
        offset, start = offset + len(block) - len(row), 0
        if not _LIST.match(row):
            masked = _LINK.sub(lambda m: "x" * len(m[0]), row)
            for boundary in _BOUNDARY.finditer(masked):
                yield offset + start, row[start : boundary.start()], False
                start = boundary.end()
        yield offset + start, row[start:].rstrip(), outgoing


def _references(body: list[tuple[int, str, bool]], text: str) -> list[tuple[str, str, str, int]]:
    """@param body (list): blocks. @param text (str): source. @return (list): links."""
    refs = []
    for start, quote, outgoing in _quotes(body):
        marker = _LIST.match(quote)
        for link in _LINK.finditer(quote):
            target = re.split(r"\\?\||#", link[1], maxsplit=1)[0].strip()
            typed = marker and _TYPED.fullmatch(quote, marker.end(), link.start())
            if target:
                label = typed[1] if typed else ""
                is_type = label and upper(label) == label and (outgoing or lower(label) != label)
                left, right = (max(0, link.start() - 32), link.end() + 32) if len(quote) > 160 else (0, len(quote))
                evidence = text[start + left : start + min(right, len(quote))]
                refs.append((label if is_type else "LINKS_TO", target, evidence, start + left))
            if outgoing and typed and quote.startswith(" {", link.end()) and _serialized(quote[link.end() + 1 :]):
                break
    return refs
