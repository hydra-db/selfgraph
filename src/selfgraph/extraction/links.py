from __future__ import annotations

import json
import posixpath
import re
from collections import defaultdict
from collections.abc import Iterator
from dataclasses import dataclass

from .. import _ops, _serde, ids
from .._export import _stem
from .._marks import MARK_CLASS
from .._unicode import ALNUM_CLASS, WORD_CLASS, LazyPattern, casefold, lower, upper
from ..errors import ValidationError, mask_uri
from ..ids import _require_str, canonical_entity_id, content_hash, entity_id, normalize_rel_type, normalize_text
from ..models import EntityInput, EvidenceInput, Extraction, InsertWarning, RelationInput
from ..schema import Schema, canonical_entity_ref, canonical_entity_type
from .chunking import _CLOSING, _FENCE, _FENCE_END, _HEADING, _LIST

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
_QUOTED = r""""(?:\\.|[^"\\\n])*"|'(?:''|[^'\n])*'"""
_COMMENT = re.compile(r"(?<!\w)(?:" + _QUOTED + r")|(?<!\S)#.*")
_VALUE = re.compile(_QUOTED + r"""|[^,'"\s][^,]*""")
_EXPORT = re.compile(
    r'^---\nid: (".+")\ntype: "(.+)"\n(?:aliases: \[.*\]\n)?---\n# (.+)\n'
    r"(?:\n## (?:Properties|Links|Decisions)\n(?:- .*\n)+)*"
)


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


@dataclass
class Note:
    id: str
    name: str
    type: str
    aliases: list[str]
    tags: list[str]
    refs: list[tuple[str, str, str, int]]
    warnings: list[InsertWarning]
    exported: bool = False

    def facts(self, source: str, prose: Extraction) -> Extraction:
        """Join facts. @param source (str): ID. @param prose (Extraction): facts. @return (Extraction): both."""
        if self.id.startswith("decision:"):
            return prose
        entities = [EntityInput(id=self.id, name=self.name, type=self.type, aliases=self.aliases)]
        edges: dict[tuple[str, str], list[EvidenceInput]] = defaultdict(list)
        for tag in self.tags:
            eid = entity_id("Tag", tag)
            if ("TAGGED", eid) not in edges:
                entities.append(EntityInput(id=eid, name=tag, type="Tag"))
                edges["TAGGED", eid] = []
        for kind, target, quote, start in self.refs:
            edges[kind, target].append(EvidenceInput(source_id=source, quote=quote, start_offset=start))
        links = [
            RelationInput(from_entity=self.id, type=kind, to_entity=target, evidence=evidence)
            for (kind, target), evidence in edges.items()
        ]
        return prose.model_copy(update={"entities": entities + prose.entities, "relations": links + prose.relations})


def _parse_note(text: str, path: str, schema: Schema | None, source: str) -> tuple[Note, bool]:
    """Read a note. @param text (str): Markdown. @param path (str): relative path. @param schema (Schema | None): names.
    @param source (str): path. @return (tuple): note and whether its ID was generated."""
    stem, rows = posixpath.basename(path), text.split("\n")
    end = next((i for i, r in enumerate(rows[1:], 1) if r.rstrip() in ("---", "...")), 0) if rows[0] == "---" else 0
    decision = re.match(r'^---\nid: ("decision:.+")\nstatus: ".+"\n---\n# .+', text)
    if decision and source.split("/")[-2:-1] == ["decisions"] and (did := _serde._loads(decision[1], "")):
        return Note(did, stem, "Note", [], [], [], []), False
    clean = _COMMENT.sub(lambda m: "" if m[0].startswith("#") else m[0], "\n".join(rows[1:end]))
    fields = dict(re.findall(r"(?m)^(\w+):(.*(?:\n(?:(?:[ \t\]]|-(?=[ \t]|$)).*)?)*)", clean))
    warnings, aliases, tags = [], [], []
    eid, kind = "", canonical_entity_type("Note", schema)
    for key in (k for k in ("type", "id", "aliases", "tags") if k in fields):
        field = fields[key].strip()
        if key in ("type", "id"):
            values = [""] if re.match(r"-(?:\s|$)", field) else [field]
        elif field.startswith("["):
            values = _VALUE.findall(field[1:-1]) if field.endswith("]") else [""]
        else:
            values = [s for i, s in enumerate(re.split(r"(?m)^[ \t]*-(?=[ \t]|$)", field)) if i or s]
        for raw in values:
            value = raw.strip()
            if value.startswith('"'):
                value = _serde._loads(value, "")
            elif value.startswith("'") and value.endswith("'"):
                value = value[1:-1].replace("''", "'")
            try:
                if key == "type":
                    candidate = canonical_entity_type(value, schema)
                    _ops._validate_entity_identity(entity_id(candidate, "note"), candidate, "note")
                    kind = candidate
                elif key == "id":
                    candidate = canonical_entity_id(canonical_entity_ref(value, kind, schema))
                    _ops.placeholder_identity(candidate)
                    _ops._require_id_matches_type(candidate, kind)
                    eid = candidate
                elif key == "tags":
                    _ops._validate_entity_identity(entity_id("Tag", value), "Tag", value)
                    tags.append(value)
                else:
                    _require_str("entity alias", value)
                    aliases.append(value)
            except ValidationError:
                message = f"ignored front matter {key}"
                warnings.append(InsertWarning(code="front_matter_ignored", message=message, source_id=source))
    title = ""
    if match := _EXPORT.fullmatch(text):
        options = (match[3], f"{match[3]} ({match[2]})", _serde._loads(match[1], ""))
        stems = [normalize_text(_stem(s)) if not ids._has_control(s) else "" for s in options]
        filename = normalize_text(stem)
        if filename in stems or re.sub(r" (?:[2-9]|[1-9][0-9]+)$", "", filename) == stems[-1]:
            title = match[3]
    body = _body(rows, end + 2 if title else end + 1 if end else 0, bool(title))
    heading = next((m[2] for _, r, _ in body if (m := _HEADING.fullmatch(r)) and m[1] == "#" and m[2]), "")
    name = (title or _CLOSING.sub("", heading)).strip() or stem
    if ids._is_blank(name) or ids._has_control(name):
        warnings.append(InsertWarning(code="heading_ignored", message="used filename as note name", source_id=source))
        name = stem
    key = path if "/" in path or source.lower().endswith(".md") else name
    refs = _references(body, text)
    return Note(eid or entity_id(kind, key), name, kind, aliases, tags, refs, warnings, bool(title)), not eid


def notes(sources: dict[str, str], folder: str | None = None, schema: Schema | None = None) -> dict[str, Note]:
    """Resolve paths before filenames, headings and aliases. @param sources (dict): Markdown by path.
    @param folder (str | None): root. @param schema (Schema | None): names. @return (dict): notes by path."""
    prefix = f"{folder}/" if folder else ""
    result, note_type = {}, canonical_entity_type("Note", schema)
    exact, files, names, missing = (defaultdict[str, set[str]](set) for _ in range(4))
    claimed: dict[str, tuple[str, bool]] = {}
    for source, text in sources.items():
        path = re.sub(r"\.md$", "", source.removeprefix(prefix), flags=re.I)
        try:
            note, derived = _parse_note(text, path, schema, source)
            owner, owner_derived = claimed.get(note.id, ("", False))
            if owner and (derived or owner_derived):
                raise ValidationError(f"conflicting note IDs with {mask_uri(owner)}", field="links")
        except ValidationError as exc:
            raise ValidationError(f"{mask_uri(source)}: {exc}", code=exc.code, field=exc.field) from exc
        result[source], claimed[note.id] = note, (source, derived)
        path = casefold(normalize_text(path))
        exact[path].add(note.id)
        files[path.rsplit("/", 1)[-1]].add(note.id)
        for key in [note.name, *note.aliases]:
            names[casefold(normalize_text(key))].add(note.id)

    def resolve(target: str, source: str, note: Note) -> tuple[str, str]:
        """@param target (str): link. @param source (str): path. @param note (Note): owner. @return (tuple): ID, key."""
        relative = target.startswith(("./", "../"))
        if relative:
            target = posixpath.normpath(posixpath.join(posixpath.dirname(source.removeprefix(prefix)), target))
        key = casefold(normalize_text(target))
        stem = key.removesuffix(".md") or key
        for index in (exact,) if relative else (exact, files, names):
            if matches := index.get(key) or index.get(stem):
                if len(matches) > 1:
                    raise ValidationError(f"ambiguous wiki link in {mask_uri(source)}, use a path", field="links")
                return next(iter(matches)), ""
        if ids._is_blank(stem) or ids._has_control(stem):
            note.warnings.append(InsertWarning(code="wiki_link_ignored", message="invalid link", source_id=source))
            return "", ""
        eid = entity_id(note_type, stem)
        missing[eid].add(stem)
        return eid, stem

    targets = {(src, t): resolve(t, src, note) for src, note in result.items() for _, t, _, _ in note.refs}
    for source, note in result.items():
        try:
            if not note.id.startswith("decision:"):
                _ops._validate_entity_identity(note.id, note.type, note.name)
            resolved = []
            for kind, target, quote, start in note.refs:
                eid, key = targets[source, target]
                if key:
                    if note.exported and quote.startswith("- [[decisions/"):
                        continue
                    if len(missing[eid]) > 1 or eid in claimed:
                        eid += "/" + content_hash(key.encode())
                    while eid in claimed:
                        eid += "/wiki"
                    _ops.placeholder_identity(eid)
                if eid and not eid.startswith("decision:"):
                    if not _ops._is_relation_type(normalize_rel_type(kind)):
                        message = "reserved relation type replaced with LINKS_TO"
                        warning = InsertWarning(code="dropped_reserved_relation", message=message, source_id=source)
                        note.warnings.append(warning)
                        kind = "LINKS_TO"
                    resolved.append((kind, eid, quote, start))
            note.refs = resolved
        except ValidationError as exc:
            raise ValidationError(f"{mask_uri(source)}: {exc}", code=exc.code, field=exc.field) from exc
    return result
