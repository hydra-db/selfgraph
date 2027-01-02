from __future__ import annotations

import json
import re
from collections.abc import Iterator

from .. import _serde
from .._marks import MARK_CLASS
from .._unicode import ALNUM_CLASS, WORD_CLASS, LazyPattern, lower, upper
from .chunking import _FENCE, _FENCE_END, _HEADING, _LIST

_BREAK = re.compile(
    r"(?ais) {0,3}(?:([-_*])(?: *\1){2,} *|</?(?:address|article|aside|base|basefont|blockquote|body|dd|"
    r"caption|center|col|colgroup|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|"
    r"h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|pre|"
    r"script|search|section|style|summary|table|tbody|td|textarea|tfoot|th|thead|title|tr|track|ul)(?=[ />]|$).*)"
)
_DEEP = re.compile(r" {4,}" + _FENCE.pattern)
_QUOTE = re.compile(r" {0,3}> ?")
_ITEM = re.compile(_QUOTE.pattern + "|" + _LIST.pattern + r"(?: {1,4}(?=[^ ])|[ \t]|$)| {0,3}\[\^[^\]]+\]: *")
_LINK = re.compile(r"(?<![\\!])\[\[([^\[\]\n\x00]+)\]\]")
_SPAN = re.compile(r"(?<!\\)\||`+|<!--|--!?>|%%|</(pre|code|script)\s*>|<(?:pre|code|script)(?=[\s/>]|$)", re.I | re.A)
_MARKER = re.compile(_LINK.pattern + r"|(?<![\\`])`+|(?<!\\)(?:<!--|%%|<(?:pre|code|script)(?=[\s/>]|$))", re.I | re.A)
_ESCAPED_PAIRS = re.compile(r"(?<!\\)(?:\\\\)+(?=\[\[|`|<!--|%%|<)")
_BOUNDARY = LazyPattern(
    rf"(?<=[.!?])(?<!(?<![{WORD_CLASS}])(?ai:Dr|Mr|Ms)\.)(?<!(?<![{WORD_CLASS}])(?ai:Mrs)\.)(?<!(?<![{WORD_CLASS}])(?ai:Prof)\.)\s+"
)
_TYPED = LazyPattern(rf"\s*([{ALNUM_CLASS}][{WORD_CLASS}{MARK_CLASS}]*)\s+")


def _container(row: str) -> tuple[str, int, bool, bool]:
    """Read prefixes. @param row (str): source line. @return (tuple): content, depth, list and block boundaries."""
    line, depth, item = row.strip(), 0, False
    while prefix := _ITEM.match(line):
        if prefix[0].startswith(">"):
            depth += 1
        else:
            item = True
        line = line[prefix.end() :].lstrip()
    separate = not line or bool(_HEADING.fullmatch(line) or _FENCE.match(line) or re.fullmatch("=+", line))
    return line, depth, item, separate


def _span_ends(rows: list[str]) -> dict[int, int]:
    """Index the next closer in each block. Keep block markup separate from inline spans.
    @param rows (list): lines. @return (dict): source offsets from opener to end."""
    size = sum(len(row) + 1 for row in rows)
    offset, deeper, blank = size, 0, size
    block: dict[str, int] = {}
    document: dict[str, int] = {}
    ends = {}
    content = [_container(row) for row in rows]
    tables = set()
    for i, (line, depth, _, _) in enumerate(content):
        if not i or "|" not in line or content[i - 1][1] != depth:
            continue
        if i - 1 in tables:
            tables.add(i)
        elif "|" in content[i - 1][0] and "-" in line and re.fullmatch(r"[ |:\t-]+", line):
            tables.update((i - 1, i))
    for i in reversed(range(len(rows))):
        row = rows[i]
        offset -= len(row) + 1
        line, depth, item, boundary = content[i]
        table = i in tables or line.startswith("|")
        separate = boundary or table
        if separate or deeper > depth:
            block.clear()
        lead = len(row.rstrip()) - len(line)
        if not line:
            blank = offset
        elif line.lower() == "<code>":
            prev, quotes, _, boundary = content[i - 1] if i else ("", 0, False, True)
            if item or depth > quotes or boundary or _BREAK.fullmatch(prev):
                ends[offset + lead] = blank
        for token in reversed(list(_SPAN.finditer(row))):
            key = token[0].lower()
            at = offset + token.start()
            if table and key == "|":
                block.clear()
                continue
            if token[1] or key.startswith("--"):
                key = "<" + token[1].lower() if token[1] else "<!--"
                block[key] = document[key] = offset + token.end()
                continue
            close = block.get(key)
            if key.startswith("`"):
                block[key] = offset + token.end()
            elif token.start() == lead and key in ("<!--", "%%", "<pre", "<script"):
                close = document.get(key, size)
            if close is not None:
                ends[at] = close
            if key == "%%":
                block[key] = document[key] = offset + token.end()
        if separate or item or (_BREAK.fullmatch(line) and not line.startswith("</")):
            block.clear()
        deeper = depth
    return ends


def _visible(row: str, offset: int, end: int, mask: str, spans: dict[int, int]) -> tuple[str, int, str]:
    """Mask spans across lines. @param row (str): line. @param offset (int): start. @param end (int): hidden until.
    @param mask (str): NUL for code, else space. @param spans (dict): ranges. @return (tuple): line, end and mask."""
    row = _ESCAPED_PAIRS.sub(lambda m: "\x00" * len(m[0]), row)
    start = pos = max(0, end - offset)
    pieces = [mask * min(pos, len(row))]
    while token := _MARKER.search(row, pos):
        pos = token.end()
        if token[1] or offset + token.start() not in spans:
            continue
        end, mask = spans[offset + token.start()], "\x00" if token[0].startswith("`") else " "
        pieces.append(row[start : token.start()])
        start = pos = min(len(row), end - offset)
        pieces.append(mask * (pos - token.start()))
    return "".join(pieces) + row[start:], end, mask


def _serialized(value: str) -> bool:
    """Check exported data. @param value (str): property JSON. @return (bool): whether it parsed."""
    try:
        json.loads(value, parse_constant=_serde._reject_json_constant)
        return True
    except (ValueError, RecursionError):
        return False


def _export_data(row: str, section: str) -> bool:
    """Skip serialized values. @param row (str): line. @param section (str): export heading. @return (bool): data."""
    if section == "## Properties" and row.startswith("- "):
        return any(_serialized(row[m.end() :]) for m in re.finditer(": ", row))
    bare = section == "## Links" and re.fullmatch(r"- \S+ [^\s\[]+:\S+ (\{.*\})", row, re.S)
    return bool(bare and _serialized(bare[1]))


def _body(rows: list[str], first: int, exported: bool) -> list[tuple[int, str, bool]]:
    """Group Markdown blocks. Deep fences own their padding. Indented code ends only on dedent.
    @param rows (list): lines. @param first (int): start. @param exported (bool): export. @return (list): blocks."""
    body, block, parents, paragraph = [], [], [], False
    fence = section = ""
    spans, hidden, mask = _span_ends(rows), 0, " "
    start = offset = sum(len(row) + 1 for row in rows[:first])
    for i, row in enumerate([*rows[first:], ""], first):
        here, offset = offset, offset + len(row) + 1
        if exported:
            if row.startswith("## "):
                section = row
            elif section and row.startswith("- ") and not _export_data(row, section):
                body.append((here, row, section == "## Links"))
            continue
        following = rows[i + 1].rstrip() if i + 1 < len(rows) else ""
        comment = hidden > here
        if not comment or not paragraph or not row.rstrip().strip(" >\t"):
            line, depth, pos = row.removesuffix("\r").expandtabs(4), 0, 0
            for indent in parents:
                prefix = indent or ((quote := _QUOTE.match(line, pos)) and quote[0])
                if not prefix or line.rstrip()[pos : pos + len(prefix)].ljust(len(prefix)) != prefix:
                    break
                pos += len(prefix)
                depth += 1
            if comment and depth != len(parents):
                comment, hidden = False, 0
            pad = len(fence) - len(fence.lstrip())
            if fence and depth == len(parents) and (line.startswith(fence[:pad], pos) or not line[pos:].strip()):
                if (close := _FENCE_END.fullmatch(line, pos + pad)) and close[1].startswith(fence[pad:] or fence):
                    fence, paragraph = "", bool(pad)
                continue
            matched, line = parents[:depth], "" if comment else line[pos:]
            underline = paragraph and depth == len(parents) and re.fullmatch(r" {0,3}(?:=+|-+) *", line)
            while not underline and not _BREAK.fullmatch(line) and (prefix := _ITEM.match(line)):
                paragraph = False
                padding = 4 if "[^" in prefix[0] else len(prefix[0]) + (not prefix[0].endswith(" "))
                matched.append("" if prefix[0].lstrip().startswith(">") else " " * padding)
                line = line[prefix.end() :]
            if len(matched) > depth and not line.strip() and re.sub(r"[ \t]", "", following) == ">" * row.count(">"):
                matched.pop()
            deep = _DEEP.match(line) if paragraph else re.match(r" {4}", line.rstrip())
            fence = mark[1] if (mark := _FENCE.match(line)) else deep[0] if deep else ""
            boundary = (
                fence
                or underline
                or _BREAK.fullmatch(line)
                or _HEADING.fullmatch(line)
                or not line.strip()
                or line.lstrip().startswith(("<!--", "%%"))
                or (not paragraph and line.strip().lower() == "<code>")
            )
            parents = parents if paragraph and not boundary else matched
            paragraph = not boundary
        if not fence:
            row, hidden, mask = _visible(row, here, hidden, mask, spans)
        heading = _HEADING.fullmatch(row)
        continuation = parents and (not following or following.startswith(("  ", "\t")))
        split = _BREAK.fullmatch(row.removesuffix("\r")) or (
            _LIST.match(rows[i].lstrip()) if row.strip() else not continuation
        )
        if block and (heading or fence or i == len(rows) or split):
            body.append((start, "\n".join(block), False))
            block = []
        if heading:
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
        row = block.lstrip()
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
            marker = None
            if target:
                label = typed[1] if typed else ""
                is_type = label and upper(label) == label and (outgoing or lower(label) != label)
                left, right = (max(0, link.start() - 32), link.end() + 32) if len(quote) > 160 else (0, len(quote))
                evidence = text[start + left : start + min(right, len(quote))]
                refs.append((label if is_type else "LINKS_TO", target, evidence, start + left))
            if outgoing and typed and quote.startswith(" {", link.end()) and _serialized(quote[link.end() + 1 :]):
                break
    return refs
