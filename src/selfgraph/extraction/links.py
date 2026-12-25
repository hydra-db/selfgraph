from __future__ import annotations

import json
import posixpath
import re
from collections.abc import Iterator
from dataclasses import dataclass

from .. import _ops, _serde
from .._export import _stem
from .._marks import MARK_CLASS
from .._unicode import ALNUM_CLASS, WORD_CLASS, LazyPattern, casefold, lower, upper
from ..errors import ValidationError, mask_uri
from ..ids import canonical_entity_id, content_hash, entity_id, normalize_rel_type, normalize_text
from ..models import EntityInput, EvidenceInput, Extraction, RelationInput
from ..schema import Schema, canonical_entity_ref, canonical_entity_type
from .chunking import _CLOSING, _FENCE, _FENCE_END, _HEADING, _LIST

_LINK = re.compile(r"(?<![\\`])(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|(?<![\\!])\[\[([^\[\]\n]+)\]\]")
_MARKER = re.compile(_LINK.pattern + r"|(?<!\\)(<!--|%%)")
_BOUNDARY = LazyPattern(
    rf"(?<=[.!?])(?<!(?<![{WORD_CLASS}])(?ai:Dr|Mr|Ms)\.)(?<!(?<![{WORD_CLASS}])(?ai:Mrs)\.)(?<!(?<![{WORD_CLASS}])(?ai:Prof)\.)\s+"
)
_TYPED = LazyPattern(rf"\s*([{ALNUM_CLASS}][{WORD_CLASS}{MARK_CLASS}]*)\s+")
_VALUE = re.compile(r""""(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^,'"\s][^,]*""")


def _scalar(value: str) -> str:
    """Unquote a scalar. @param value (str): front matter. @return (str): text."""
    if value.startswith('"'):
        try:
            return json.loads(value)
        except json.JSONDecodeError:
            return value
    return value[1:-1].replace("''", "'") if value.startswith("'") and value.endswith("'") else value


def _fields(rows: list[str]) -> dict[str, list[str]]:
    """Read note metadata. @param rows (list): front matter. @return (dict): strings by field."""
    fields: dict[str, list[str]] = {}
    key = ""
    for row in rows:
        item = row.strip()
        if not item or item.startswith("#"):
            continue
        if item.startswith("- ") and key in ("aliases", "tags"):
            fields[key].append(_scalar(item[2:].strip()))
        elif not row[0].isspace():
            key, _, value = row.partition(":")
            value = value.strip()
            if key in ("aliases", "tags") and value.startswith("["):
                if not value.endswith("]"):
                    raise ValidationError(f"unclosed {key} list in front matter", field="links")
                fields[key] = [_scalar(x.strip()) for x in _VALUE.findall(value[1:-1]) if x.strip()]
            elif key in ("type", "id", "aliases", "tags"):
                fields[key] = [_scalar(value)] if value else []
    return fields


def _visible(row: str, end: str, fresh: bool, section: str) -> tuple[str, str]:
    """Mask comments and code, keeping the width and bullet of serialized list items.
    @param section (str): export section.
    @param row (str): line. @param end (str): closer. @param fresh (bool): new block. @return (tuple): line and closer.
    """
    if not end and fresh and row.startswith(("    ", "\t")) and not _LIST.match(row.lstrip()):
        return "", ""
    prop = not end and section == "## Properties" and row.startswith("- ")
    if prop and any(_serialized(row[m.end() :]) for m in re.finditer(": ", row)):
        return "- ".ljust(len(row), "."), ""
    if not end and section == "## Links":
        bare = re.fullmatch(r"- \S+ [^\s\[]+:\S+ (\{.*\})", row, re.S)
        if bare and _serialized(bare[1]):
            return "- ".ljust(len(row), "."), ""
        if "]] " in row and _serialized(row.partition("]] ")[2]):
            return row, ""
    if not end and "<!--" not in row and "%%" not in row:
        return row, ""
    parts, start = [], 0
    while start < len(row):
        pos = start
        if not end:
            token = next((m for m in _MARKER.finditer(row, start) if m[3]), None)
            if not token:
                break
            parts.append(row[start : token.start()])
            end = "-->" if token[3] == "<!--" else "%%"
            start, pos = token.span()
        close = row.find(end, pos)
        if close < 0:
            break
        pos = close + len(end)
        parts.append(" " * (pos - start))
        start, end = pos, ""
    parts.append(" " * (len(row) - start) if end else row[start:])
    return "".join(parts), end


def _serialized(value: str) -> bool:
    """Check exported data. @param value (str): property JSON. @return (bool): whether it parsed."""
    try:
        json.loads(value, parse_constant=_serde._reject_json_constant)
        return True
    except (ValueError, RecursionError):
        return False


def _breaks(block: list[str], row: str, following: str) -> bool:
    """Keep list continuations after blank lines.
    @param block (list): lines. @param row (str): line. @param following (str): next line. @return (bool): split.
    """
    if row.strip():
        return bool(_LIST.match(row.lstrip()))
    return not ((not following.strip() or following.startswith(("  ", "\t"))) and _LIST.match(block[0].lstrip()))


def _body(rows: list[str], first: int, exported: bool) -> list[tuple[int, str]]:
    """Group Markdown blocks.
    @param rows (list): lines. @param first (int): body index. @param exported (bool): sections. @return (list): blocks.
    """
    body, block, indents = [], [], [0]
    fence = comment = section = ""
    offset = start = 0
    lines = [*rows, ""]
    for i, row in enumerate(lines):
        here = offset
        offset += len(row) + 1
        if i < first:
            continue
        line = re.sub(r"^(?: {0,3}> ?)+", "", row)
        quote = row[: len(row) - len(line)].replace(" ", "")
        line = line.replace("\t", "    ")
        spaces = len(line) - len(line.lstrip(" "))
        if fence:
            close = _FENCE_END.fullmatch(line[indents[-1] :])
            if spaces >= indents[-1] and close and (quote + close[1]).startswith(fence):
                fence = ""
            continue
        if not comment and line.strip():
            while spaces < indents[-1]:
                indents.pop()
            if item := _LIST.match(line, spaces):
                indents.append(item.end() + 1)
        mark = None if comment else _FENCE.match(line[indents[-1] :])
        if not mark:
            row, comment = _visible(row, comment, not block and not indents[-1], section)
        heading = _HEADING.fullmatch(row)
        if block and (mark or heading or i == len(rows) or _breaks(block, row, lines[i + 1])):
            body.append((start, "\n".join(block)))
            block = []
        if mark:
            fence = quote + mark[1]
        elif heading:
            if exported:
                section = row
            body.append((here, row))
        elif block or row.strip():
            if not block:
                start = here
            block.append(row)
    return body


def _quotes(body: list[tuple[int, str]], exported: bool) -> Iterator[tuple[int, str, bool]]:
    """Split quotes. @param body (list): blocks. @param exported (bool): sections. @return (Iterator): quotes."""
    section = ""
    for offset, block in body:
        if exported and _HEADING.fullmatch(block):
            section = block
        if section == "## Decisions" and re.fullmatch(r"- \[\[decisions/[^\]]+\]\]", block.rstrip()):
            continue
        if "[[" not in block:
            continue
        row = block.lstrip()
        offset += len(block) - len(row)
        start = 0
        if not _LIST.match(row):
            masked = _LINK.sub(lambda m: "x" * len(m[0]), row)
            for boundary in _BOUNDARY.finditer(masked):
                yield offset + start, row[start : boundary.start()], False
                start = boundary.end()
        yield offset + start, row[start:].rstrip(), section == "## Links"


def _references(body: list[tuple[int, str]], exported: bool) -> list[tuple[str, str, str, int]]:
    """Read links. @param body (list): blocks. @param exported (bool): sections. @return (list): links."""
    refs = []
    for start, quote, outgoing in _quotes(body, exported):
        marker = _LIST.match(quote)
        for link in _LINK.finditer(quote):
            if not link[2]:
                continue
            target = re.split(r"\\?\||#", link[2], maxsplit=1)[0].strip()
            typed = marker and _TYPED.fullmatch(quote, marker.end(), link.start())
            if target:
                kind = "LINKS_TO"
                if typed and upper(typed[1]) == typed[1] and (outgoing or lower(typed[1]) != typed[1]):
                    kind = typed[1]
                refs.append((kind, target, quote, start))
            if outgoing and typed and quote.startswith(" {", link.end()) and _serialized(quote[link.end() + 1 :]):
                break
    return refs


@dataclass
class Note:
    id: str
    name: str
    type: str
    aliases: list[str]
    tags: list[str]
    refs: list[tuple[str, str, str, int]]

    def facts(self, source: str, prose: Extraction) -> Extraction:
        """Join facts. @param source (str): ID. @param prose (Extraction): facts. @return (Extraction): both."""
        if self.id.startswith("decision:"):
            return prose
        entities = [EntityInput(id=self.id, name=self.name, type=self.type, aliases=self.aliases)]
        edges: dict[tuple[str, str], list[EvidenceInput]] = {}
        for tag in self.tags:
            eid = entity_id("Tag", tag)
            if ("TAGGED", eid) not in edges:
                entities.append(EntityInput(id=eid, name=tag, type="Tag"))
                edges["TAGGED", eid] = []
        for kind, target, quote, start in self.refs:
            evidence = EvidenceInput(source_id=source, quote=quote, start_offset=start)
            edges.setdefault((kind, target), []).append(evidence)
        relations = [
            RelationInput(from_entity=self.id, type=kind, to_entity=target, evidence=evidence)
            for (kind, target), evidence in edges.items()
        ]
        combined = {"entities": entities + prose.entities, "relations": relations + prose.relations}
        return prose.model_copy(update=combined)


def _parse_note(text: str, stem: str, schema: Schema | None) -> tuple[Note, bool]:
    """Read a note, treating a matching export title as literal text before masking comments.
    @param text (str): Markdown. @param stem (str): filename. @param schema (Schema | None): names.
    @return (tuple): note and whether its ID was generated.
    """
    rows = text.split("\n")
    end = next((i for i, r in enumerate(rows[1:], 1) if r in ("---", "...")), 0) if rows[0] == "---" else 0
    fields = _fields(rows[1:end])
    given = fields.get("id")
    exported = bool(given and fields.get("type"))
    first = end + 1 if end else 0
    while first < len(rows) and not rows[first].strip():
        first += 1
    title = ""
    if exported and first < len(rows) and rows[first].startswith("# "):
        raw = rows[first][2:]
        options = (raw, f"{raw} ({fields['type'][0]})", fields["id"][0])
        stems = [normalize_text(_stem(option)) for option in options]
        filename = normalize_text(stem)
        if filename in stems or re.sub(r" (?:[2-9]|[1-9][0-9]+)$", "", filename) == stems[-1]:
            title = raw
            first += 1
    body = _body(rows, first, exported)
    if not title:
        title = next((m[2] for _, r in body if (m := _HEADING.fullmatch(r)) and m[1] == "#" and m[2]), "")
    name = (title if exported else _CLOSING.sub("", title)).strip() or stem
    kind = (fields.get("type") or ["Note"])[0]
    eid = canonical_entity_id(given[0]) if given else ""
    aliases, tags = fields.get("aliases", []), fields.get("tags", [])
    if kind == "Note" and eid.startswith("decision:"):
        return Note(eid, name, kind, aliases, tags, []), False
    kind = canonical_entity_type(kind, schema)
    eid = canonical_entity_ref(eid, kind, schema) if given else entity_id(kind, name)
    EntityInput(id=eid, name=name, type=kind, aliases=aliases)
    _ops._require_id_matches_type(eid, kind)
    for tag in tags:
        _ops._validate_entity_identity(entity_id("Tag", tag), "Tag", tag)
    refs = _references(body, exported)
    if exported or "<!--" in text or "%%" in text:
        refs = [(k, t, text[i : i + len(q)], i) for k, t, q, i in refs]
    return Note(eid, name, kind, aliases, tags, refs), not given


def notes(sources: dict[str, str], folder: str | None = None, schema: Schema | None = None) -> dict[str, Note]:
    """Resolve paths before file names, headings and aliases.
    @param sources (dict): Markdown by path. @param folder (str | None): root.
    @param schema (Schema | None): canonical names. @return (dict): notes by source.
    """
    result = {}
    names: dict[str, set[str]] = {}
    exact: dict[str, set[str]] = {}
    files: dict[str, set[str]] = {}
    paths: dict[str, str] = {}
    generated: dict[str, list[str]] = {}
    explicit: dict[str, str] = {}
    for source, text in sources.items():
        path = re.sub(r"\.md$", "", source.removeprefix(f"{folder}/") if folder else source, flags=re.I)
        try:
            note, derived = _parse_note(text, path.rsplit("/", 1)[-1], schema)
        except ValidationError as exc:
            raise ValidationError(f"{mask_uri(source)}: {exc}", code=exc.code, field=exc.field) from exc
        result[source], paths[source] = note, path
        if derived:
            generated.setdefault(note.id, []).append(source)
        else:
            explicit[note.id] = source
    claimed = explicit.copy()
    for eid, group in generated.items():
        for source in group:
            note = result[source]
            if len(group) > 1 or eid in explicit:
                note.id = entity_id(note.type, paths[source])
            if note.id in claimed:
                raise ValidationError(
                    f"conflicting note IDs for {mask_uri(claimed[note.id])} and {mask_uri(source)}", field="links"
                )
            claimed[note.id] = source
    for source, note in result.items():
        path = casefold(normalize_text(paths[source]))
        exact.setdefault(path, set()).add(note.id)
        files.setdefault(path.rsplit("/", 1)[-1], set()).add(note.id)
        for key in [note.name, *note.aliases]:
            names.setdefault(casefold(normalize_text(key)), set()).add(note.id)

    note_type = canonical_entity_type("Note", schema)
    missing: dict[str, set[str]] = {}

    def resolve(target: str, source: str) -> tuple[str, str]:
        """Find a note. @param target (str): link. @param source (str): path. @return (tuple): ID and unresolved key."""
        relative = target.startswith(("./", "../"))
        if relative:
            target = posixpath.normpath(posixpath.join(posixpath.dirname(paths[source]), target))
        key = casefold(normalize_text(target))
        stem = key.removesuffix(".md") or key
        for index in (exact,) if relative else (exact, files, names):
            matches = index.get(key) or index.get(stem)
            if matches:
                if len(matches) > 1:
                    raise ValidationError(f"ambiguous wiki link in {mask_uri(source)}, use a path", field="links")
                return next(iter(matches)), ""
        eid = entity_id(note_type, stem)
        missing.setdefault(eid, set()).add(stem)
        return eid, stem

    targets = {(src, t): resolve(t, src) for src, note in result.items() for _, t, _, _ in note.refs}
    for source, note in result.items():
        if note.type == "Note" and note.id.startswith("decision:"):
            continue
        try:
            _ops._validate_entity_identity(note.id, note.type, note.name)
            resolved = []
            for kind, target, quote, start in note.refs:
                eid, key = targets[source, target]
                if key:
                    if len(missing[eid]) > 1 or eid in claimed:
                        eid += "/" + content_hash(key.encode())
                    while eid in claimed:
                        eid += "/wiki"
                    _ops.placeholder_identity(eid)
                if not eid.startswith("decision:"):
                    _ops._reject_reserved_rel_type(normalize_rel_type(kind), kind)
                    resolved.append((kind, eid, quote, start))
            note.refs = resolved
        except ValidationError as exc:
            raise ValidationError(f"{mask_uri(source)}: {exc}", code=exc.code, field=exc.field) from exc
    return result
