from __future__ import annotations

import argparse
import json
import os
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import resolve_accuracy as ra  # noqa: E402

DEFINITION = 1
UTF8, UTF16, UTF32 = 1, 2, 3
UTF16_TOOLS = ("scip-java", "scip-dotnet", "scip-typescript")
CONSTRUCTORS = frozenset({"<init>", ".ctor", "__construct", "constructor", "initialize"})
_NAME = r"(`(?:[^`]|``)+`|[^\s`#./:!()\[\]]+)"
_METHOD = re.compile(_NAME + r"\([^()]*\)\.$")
_TYPE = re.compile(_NAME + r"#$")
_LAST = re.compile(_NAME + r"(?:\([^()]*\)\.|[#./:!])$")
_WORD = re.compile(r"[A-Za-z_$@][\w$]*[?!]?")


@dataclass
class Document:
    path: str
    encoding: int = 0
    occurrences: list[tuple[tuple[int, ...], str, int]] = field(default_factory=list)


@dataclass
class Index:
    tool: str = ""
    version: str = ""
    documents: list[Document] = field(default_factory=list)


def _varint(buf: bytes, pos: int) -> tuple[int, int]:
    """Decode one protobuf varint.

    @param buf (bytes): the message bytes.
    @param pos (int): where the varint starts.
    @return (tuple[int, int]): the value and the position after it.
    """
    value = shift = 0
    while True:
        byte = buf[pos]
        pos += 1
        value |= (byte & 0x7F) << shift
        if byte < 0x80:
            return value, pos
        shift += 7


def _fields(buf: bytes, start: int, end: int) -> Any:
    """Walk the fields of one protobuf message.

    @param buf (bytes): the bytes holding the message.
    @param start (int): where the message starts.
    @param end (int): where it ends.
    @return (Any): an iterator of (field number, wire type, value), the value an int or a (start, end) pair for
        length-delimited fields.
    """
    pos = start
    while pos < end:
        key, pos = _varint(buf, pos)
        number, wire = key >> 3, key & 7
        if wire == 0:
            value, pos = _varint(buf, pos)
        elif wire == 2:
            size, pos = _varint(buf, pos)
            value, pos = (pos, pos + size), pos + size
        elif wire == 1:
            value, pos = int.from_bytes(buf[pos : pos + 8], "little"), pos + 8
        elif wire == 5:
            value, pos = int.from_bytes(buf[pos : pos + 4], "little"), pos + 4
        else:
            raise ValueError(f"unsupported protobuf wire type {wire} at byte {pos}")
        yield number, wire, value


def _text(buf: bytes, span: tuple[int, int]) -> str:
    """Decode a length-delimited string field.

    @param buf (bytes): the message bytes.
    @param span (tuple[int, int]): the field's start and end.
    @return (str): the string.
    """
    return buf[span[0] : span[1]].decode("utf-8")


def _occurrence(buf: bytes, span: tuple[int, int]) -> tuple[tuple[int, ...], str, int]:
    """Decode one SCIP Occurrence: its range, symbol, and roles.

    @param buf (bytes): the index bytes.
    @param span (tuple[int, int]): the message's start and end.
    @return (tuple[tuple[int, ...], str, int]): the range as (start line, start character, end line, end character),
        0-based, the symbol, and the role bits.
    """
    numbers: list[int] = []
    typed: tuple[int, ...] | None = None
    symbol, roles = "", 0
    for number, wire, value in _fields(buf, *span):
        if number == 1 and wire == 2:
            pos = value[0]
            while pos < value[1]:
                item, pos = _varint(buf, pos)
                numbers.append(item)
        elif number == 1:
            numbers.append(value)
        elif number in (8, 9) and wire == 2:
            parts = [0, 0, 0, 0] if number == 9 else [0, 0, 0]
            for part, part_wire, part_value in _fields(buf, *value):
                if part_wire == 0 and 1 <= part <= len(parts):
                    parts[part - 1] = part_value
            typed = tuple(parts)
        elif number == 2 and wire == 2:
            symbol = _text(buf, value)
        elif number == 3 and wire == 0:
            roles = value
    if typed is not None:
        numbers = list(typed)
    if len(numbers) == 3:
        numbers.insert(2, numbers[0])
    return tuple(numbers[:4]), symbol, roles


def read_index(path: str) -> Index:
    """Read the parts of a SCIP index this benchmark needs, with no protobuf library.

    @param path (str): the index.scip file.
    @return (Index): the tool, its version, and each document's path, position encoding, and occurrences.
    """
    buf = Path(path).read_bytes()
    index = Index()
    for number, wire, value in _fields(buf, 0, len(buf)):
        if wire != 2:
            continue
        if number == 1:
            for meta_number, meta_wire, meta_value in _fields(buf, *value):
                if meta_number == 2 and meta_wire == 2:
                    for tool_number, tool_wire, tool_value in _fields(buf, *meta_value):
                        if tool_number == 1 and tool_wire == 2:
                            index.tool = _text(buf, tool_value)
                        elif tool_number == 2 and tool_wire == 2:
                            index.version = _text(buf, tool_value)
        elif number == 2:
            doc = Document(path="")
            for doc_number, doc_wire, doc_value in _fields(buf, *value):
                if doc_number == 1 and doc_wire == 2:
                    doc.path = _text(buf, doc_value)
                elif doc_number == 2 and doc_wire == 2:
                    doc.occurrences.append(_occurrence(buf, doc_value))
                elif doc_number == 6 and doc_wire == 0:
                    doc.encoding = doc_value
            index.documents.append(doc)
    return index


def constructed(symbol: str) -> str:
    """Name the type a constructor symbol builds.

    @param symbol (str): a SCIP symbol.
    @return (str): the owning type's symbol for a constructor, else the symbol unchanged.
    """
    method = _METHOD.search(symbol)
    if method is None:
        return symbol
    owner = symbol[: method.start()]
    kind = _TYPE.search(owner)
    name = method.group(1).strip("`")
    if kind is not None and (name in CONSTRUCTORS or name == kind.group(1).strip("`")):
        return owner
    return symbol


def symbol_name(symbol: str) -> str | None:
    """The name a SCIP symbol's last descriptor declares.

    @param symbol (str): a SCIP symbol.
    @return (str | None): the name, unescaped, or None for a local symbol.
    """
    found = None if symbol.startswith("local ") else _LAST.search(symbol)
    return found.group(1).strip("`").replace("``", "`") if found else None


def pick(symbols: list[str], name: str) -> list[str] | None:
    """Choose the symbols a call's callee name refers to among those an index records at its position.

    @param symbols (list[str]): the referenced symbols at the callee name.
    @param name (str): the callee name.
    @return (list[str] | None): the symbols to follow, or None when the name invokes a macro, which no declaration
        stands for.
    """
    if any(symbol.endswith("!") for symbol in symbols):
        return None
    named = [symbol for symbol in symbols if symbol_name(constructed(symbol)) == name]
    return named or symbols


def _columns(line: str, offset: int, encoding: int) -> int:
    """Turn a SCIP column offset into a count of characters.

    @param line (str): the line's text.
    @param offset (int): the offset in the document's position encoding.
    @param encoding (int): 1 for UTF-8 bytes, 2 for UTF-16 code units, 3 for characters.
    @return (int): the 0-based character column.
    """
    if encoding == UTF32:
        return offset
    if encoding == UTF16:
        units = chars = 0
        for char in line:
            if units >= offset:
                break
            units += 2 if ord(char) > 0xFFFF else 1
            chars += 1
        return chars
    return len(line.encode("utf-8")[:offset].decode("utf-8", "ignore"))


def _callee_at(text: str, start: int, end: int, callee: str) -> tuple[int, str] | None:
    """Find the name a call site calls.

    @param text (str): the file text.
    @param start (int): the call's start offset.
    @param end (int): the call's end offset.
    @param callee (str): the callee text the indexer recorded.
    @return (tuple[int, str] | None): the character offset and text of the callee's last name, or None when it
        cannot be found.
    """
    words = _WORD.findall(callee.replace("::", ".").replace("->", ".").split(".")[-1])
    if not words:
        return None
    last = words[0]
    body = text[start:end]
    at = body.find(callee)
    if at >= 0:
        tail = body.rfind(last, at, at + len(callee))
        if tail >= 0:
            return start + tail, last
    found = re.search(r"(?<![\w$])" + re.escape(last) + r"(?![\w$])", body)
    return (start + found.start(), last) if found else None


def reference_rows(project: Any, index: Index, prefix: str = "") -> list[dict[str, Any]]:
    """Answer each call site SelfGraph parses with the definition a SCIP index gives for its callee name.

    @param project (Any): the ProjectModel from resolve_accuracy.build.
    @param index (Index): the SCIP index, its paths relative to the directory it was built in.
    @param prefix (str): the measured root relative to that directory, "" when they are the same.
    @return (list[dict[str, Any]]): reference rows in the format resolve_accuracy reads, one per call site in a
        document the index covers.
    """
    lead = prefix.strip("/") + "/" if prefix.strip("/") not in ("", ".") else ""
    by_path = {model.source.path: model for model in project.files}
    encoding_default = UTF16 if index.tool in UTF16_TOOLS else UTF8
    lines: dict[str, list[str]] = {}
    documents: dict[str, Document] = {}
    for doc in index.documents:
        if doc.path.startswith(lead) and doc.path[len(lead) :] in by_path:
            documents[doc.path[len(lead) :]] = doc
    definitions: dict[str, list[tuple[str, int, int, int]]] = {}
    locals_: dict[tuple[str, str], list[tuple[str, int, int, int]]] = {}
    references: dict[str, dict[int, list[tuple[int, int, str]]]] = {}
    for path, doc in documents.items():
        text_lines = lines.setdefault(path, by_path[path].source.text.split("\n"))
        encoding = doc.encoding or encoding_default
        at: dict[int, list[tuple[int, int, str]]] = {}
        for numbers, symbol, roles in doc.occurrences:
            if len(numbers) < 4 or not symbol or numbers[0] >= len(text_lines):
                continue
            row = numbers[0]
            column = _columns(text_lines[row], numbers[1], encoding)
            end = _columns(text_lines[row], numbers[3], encoding) if numbers[2] == row else column + 1
            if roles & DEFINITION:
                site = (path, row, column, end)
                if symbol.startswith("local "):
                    locals_.setdefault((path, symbol), []).append(site)
                else:
                    definitions.setdefault(symbol, []).append(site)
            else:
                at.setdefault(row, []).append((column, end, symbol))
        references[path] = at

    def target(path: str, symbol: str) -> dict[str, Any] | None:
        """Locate the in-root declaration a symbol, or else the type it constructs, is defined at.

        @param path (str): the file the reference is in.
        @param symbol (str): the referenced symbol.
        @return (dict[str, Any] | None): the target fields, or None outside the root or off a declaration.
        """
        for each in dict.fromkeys((symbol, constructed(symbol))):
            sites = locals_.get((path, each), []) if each.startswith("local ") else definitions.get(each, [])
            for file, row, column, end in sites:
                name = lines[file][row][column:end]
                if ra._innermost(by_path[file], name, row + 1, column + 1) is not None:
                    return {
                        "target_file": file,
                        "target_line": row + 1,
                        "target_column": column + 1,
                        "target_name": name,
                    }
        return None

    rows: list[dict[str, Any]] = []
    for path in sorted(documents):
        model = by_path[path]
        text = model.source.text
        at = references[path]
        names: list[str | None] = []
        symbols: list[list[str]] = []
        for call in model.calls:
            found = _callee_at(text, call.span.start, call.span.end, call.callee)
            hits: list[str] = []
            if found is not None:
                line = text.count("\n", 0, found[0])
                column = found[0] - (text.rfind("\n", 0, found[0]) + 1)
                on_line = at.get(line, [])
                hits = [symbol for start, _, symbol in on_line if start == column]
                hits = hits or [symbol for start, end, symbol in on_line if start < column < end]
                if found[1] == "new" and any(constructed(symbol) != symbol for symbol in hits):
                    hits = [symbol for _, end, symbol in on_line if end == column - 1 and symbol.endswith("#")] or hits
            names.append(found[1] if found else None)
            symbols.append(hits)
        for number, call in enumerate(model.calls):
            span, name, hits = call.span, names[number], symbols[number]
            chosen = pick(hits, name) if hits and name else None
            if not hits and name:
                outer = sorted(
                    (other.span.end - other.span.start, index)
                    for index, other in enumerate(model.calls)
                    if other.span.start <= span.start and span.end <= other.span.end and index != number
                )
                for _, index in outer:
                    chosen = [symbol for symbol in symbols[index] if symbol_name(constructed(symbol)) == name]
                    if chosen:
                        break
            row: dict[str, Any] = {
                "file": path,
                "line": span.line,
                "column": span.column,
                "end_line": span.end_line,
                "end_column": span.end_column,
                "target_file": None,
            }
            targets = {json.dumps(t, sort_keys=True) for t in (target(path, s) for s in chosen or []) if t}
            if len(targets) == 1:
                row.update(json.loads(targets.pop()))
            rows.append(row)
    return rows


def main(argv: list[str] | None = None) -> None:
    """Parse the flags, convert one SCIP index, and write the reference file.

    @param argv (list[str] | None): the arguments, or None for the command line.
    @return (None): nothing.
    """
    parser = argparse.ArgumentParser(description="Turn a SCIP index into reference answers for resolve_accuracy.")
    parser.add_argument("root", help="the source root to measure")
    parser.add_argument("index", help="the index.scip file")
    parser.add_argument("out", help="where to write the reference JSON")
    parser.add_argument("--language", action="append", required=True, help="language ids to read; repeat")
    parser.add_argument("--prefix", default="", help="the root relative to the directory the index was built in")
    args = parser.parse_args(argv)
    project = ra.build(args.root, args.language)
    rows = reference_rows(project, read_index(args.index), args.prefix)
    Path(args.out).write_text(json.dumps(rows) + "\n", "utf-8")
    resolved = sum(1 for row in rows if row["target_file"])
    print(f"{len(rows)} calls, {resolved} resolved inside the root", file=sys.stderr)


if __name__ == "__main__":
    main()
