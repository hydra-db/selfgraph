from __future__ import annotations

import json
import posixpath
import re
from collections import defaultdict
from collections.abc import Iterator
from dataclasses import dataclass

from .. import _ops, _serde
from .._export import _stem
from .._marks import MARK_CLASS
from .._unicode import ALNUM_CLASS, WORD_CLASS, LazyPattern, casefold, lower, upper
from ..errors import ValidationError, mask_uri
from ..ids import canonical_entity_id, content_hash, entity_id, normalize_rel_type, normalize_text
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
_LINK = re.compile(r"(?<![\\`])(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|(?<![\\!])\[\[([^\[\]\n]+)\]\]")
_MARKER = re.compile(_LINK.pattern + r"|(?<!\\)(?:<!--.*?-->|%%.*?%%|(<!--|%%).*$)")
_BOUNDARY = LazyPattern(
    rf"(?<=[.!?])(?<!(?<![{WORD_CLASS}])(?ai:Dr|Mr|Ms)\.)(?<!(?<![{WORD_CLASS}])(?ai:Mrs)\.)(?<!(?<![{WORD_CLASS}])(?ai:Prof)\.)\s+"
)
_TYPED = LazyPattern(rf"\s*([{ALNUM_CLASS}][{WORD_CLASS}{MARK_CLASS}]*)\s+")
_VALUE = re.compile(r""""(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^,'"\s][^,]*""")


def _scalar(value: str) -> str:
    """Unquote a scalar. @param value (str): front matter. @return (str): text."""
    if value.startswith('"'):
        return _serde._loads(value, value)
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


def _visible(row: str, end: str, section: str) -> tuple[str, str]:
    """Mask comments and code without shifting offsets. @param row (str): line. @param end (str): open comment.
    @param section (str): export heading. @return (tuple): line and open comment."""
    prop = not end and section == "## Properties" and row.startswith("- ")
    if prop and any(_serialized(row[m.end() :]) for m in re.finditer(": ", row)):
        return "- ".ljust(len(row), "."), ""
    if not end and section == "## Links":
        bare = re.fullmatch(r"- \S+ [^\s\[]+:\S+ (\{.*\})", row, re.S)
        if bare and _serialized(bare[1]):
            return "- ".ljust(len(row), "."), ""
        if "]] " in row and _serialized(row.partition("]] ")[2]):
            return row, ""
    prefix, end = end, ""

    def mask(match: re.Match) -> str:
        """Hide comments but keep code and links. @param match (Match): token. @return (str): masked text."""
        nonlocal end
        end = match[3] or ""
        return match[0] if match[1] or match[2] else " " * len(match[0])

    return _MARKER.sub(mask, prefix + row)[len(prefix) :], end


def _serialized(value: str) -> bool:
    """Check exported data. @param value (str): property JSON. @return (bool): whether it parsed."""
    try:
        json.loads(value, parse_constant=_serde._reject_json_constant)
        return True
    except (ValueError, RecursionError):
        return False


def _body(rows: list[str], first: int, exported: bool) -> list[tuple[int, str]]:
    """Group Markdown blocks. Deep fences own their padding. Indented code ends only on dedent.
    @param rows (list): lines. @param first (int): start. @param exported (bool): export. @return (list): blocks."""
    body, block, parents, paragraph = [], [], [], False
    fence = comment = section = ""
    start = offset = sum(len(row) + 1 for row in rows[:first])
    for i, row in enumerate([*rows[first:], ""], first):
        here, offset = offset, offset + len(row) + 1
        following = rows[i + 1].rstrip() if i + 1 < len(rows) else ""
        if not comment or not paragraph or not row.rstrip().strip(" >\t"):
            line, depth, pos = row.expandtabs(4), 0, 0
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
            matched = parents[:depth]
            line = "" if comment else line[pos:]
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
        if not fence:
            row, comment = _visible(row, comment, section)
        heading = _HEADING.fullmatch(row)
        continuation = parents and (not following or following.startswith(("  ", "\t")))
        split = _BREAK.fullmatch(row) or (_LIST.match(row.lstrip()) if row.strip() else not continuation)
        if block and (heading or fence or i == len(rows) or split):
            body.append((start, "\n".join(block)))
            block = []
        if heading:
            section = row if exported else ""
            body.append((here, row))
        elif not fence and (block or row.strip()):
            start = start if block else here
            block.append(row)
    return body


def _quotes(body: list[tuple[int, str]], exported: bool) -> Iterator[tuple[int, str, bool]]:
    """Split quotes. @param body (list): blocks. @param exported (bool): sections. @return (Iterator): quotes."""
    section = ""
    for offset, block in body:
        if exported and _HEADING.fullmatch(block):
            section = block
        decision = section == "## Decisions" and re.fullmatch(r"- \[\[decisions/[^\]]+\]\]", block.rstrip())
        if "[[" not in block or decision:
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


def _references(body: list[tuple[int, str]], exported: bool, text: str) -> list[tuple[str, str, str, int]]:
    """@param body (list): blocks. @param exported (bool): export. @param text (str): source. @return (list): links."""
    refs = []
    for start, quote, outgoing in _quotes(body, exported):
        marker, evidence = _LIST.match(quote), text[start : start + len(quote)]
        for link in _LINK.finditer(quote):
            if not link[2]:
                continue
            target = re.split(r"\\?\||#", link[2], maxsplit=1)[0].strip()
            typed = marker and _TYPED.fullmatch(quote, marker.end(), link.start())
            if target:
                label = typed[1] if typed else ""
                is_type = label and upper(label) == label and (outgoing or lower(label) != label)
                refs.append((label if is_type else "LINKS_TO", target, evidence, start))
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
        relations = [
            RelationInput(from_entity=self.id, type=kind, to_entity=target, evidence=evidence)
            for (kind, target), evidence in edges.items()
        ]
        combined = {"entities": entities + prose.entities, "relations": relations + prose.relations}
        return prose.model_copy(update=combined)


def _parse_note(text: str, stem: str, schema: Schema | None, source: str) -> tuple[Note, bool]:
    """Read a note. @param text (str): Markdown. @param stem (str): filename. @param schema (Schema | None): names.
    @param source (str): path. @return (tuple): note and whether its ID was generated."""
    rows = text.split("\n")
    end = next((i for i, r in enumerate(rows[1:], 1) if r in ("---", "...")), 0) if rows[0] == "---" else 0
    fields = _fields(rows[1:end])
    warnings, eid, kind = [], "", canonical_entity_type("Note", schema)
    for key in (k for k in ("type", "id") if k in fields):
        value = (fields[key] or [""])[0]
        try:
            if key == "type":
                candidate = canonical_entity_type(value, schema)
                _ops._validate_entity_identity(entity_id(candidate, "note"), candidate, "note")
                kind = candidate
            else:
                candidate = canonical_entity_id(canonical_entity_ref(value, kind, schema))
                if not candidate.startswith("decision:"):
                    _ops.placeholder_identity(candidate)
                    if "type" not in fields:
                        _ops._require_id_matches_type(candidate, kind)
                eid = candidate
        except ValidationError:
            del fields[key]
            message = f"ignored front matter {key}"
            warnings.append(InsertWarning(code="front_matter_ignored", message=message, source_id=source))
    exported = "id" in fields and "type" in fields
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
            title, first = raw, first + 1
    body = _body(rows, first, exported)
    title = title or next((m[2] for _, r in body if (m := _HEADING.fullmatch(r)) and m[1] == "#" and m[2]), "")
    name = (title if exported else _CLOSING.sub("", title)).strip() or stem
    aliases, tags = fields.get("aliases", []), fields.get("tags", [])
    if eid.startswith("decision:") and fields.get("type", ["Note"]) == ["Note"]:
        return Note(eid, name, "Note", aliases, tags, [], warnings), False
    eid = eid or entity_id(kind, name)
    EntityInput(id=eid, name=name, type=kind, aliases=aliases)
    _ops._require_id_matches_type(eid, kind)
    for tag in tags:
        _ops._validate_entity_identity(entity_id("Tag", tag), "Tag", tag)
    refs = _references(body, exported, text)
    return Note(eid, name, kind, aliases, tags, refs, warnings), "id" not in fields


def notes(sources: dict[str, str], folder: str | None = None, schema: Schema | None = None) -> dict[str, Note]:
    """Resolve paths before filenames, headings and aliases. @param sources (dict): Markdown by path.
    @param folder (str | None): root. @param schema (Schema | None): names. @return (dict): notes by path."""
    result = {}
    exact, files, names = (defaultdict[str, set[str]](set) for _ in range(3))
    paths: dict[str, str] = {}
    generated: dict[str, list[str]] = defaultdict(list)
    explicit: dict[str, str] = {}
    for source, text in sources.items():
        path = re.sub(r"\.md$", "", source.removeprefix(f"{folder}/") if folder else source, flags=re.I)
        try:
            note, derived = _parse_note(text, path.rsplit("/", 1)[-1], schema, source)
        except ValidationError as exc:
            raise ValidationError(f"{mask_uri(source)}: {exc}", code=exc.code, field=exc.field) from exc
        result[source], paths[source] = note, path
        if derived:
            generated[note.id].append(source)
        else:
            explicit[note.id] = source
    claimed = explicit.copy()
    for eid, group in generated.items():
        for source in group:
            note = result[source]
            if len(group) > 1 or eid in explicit:
                note.id = entity_id(note.type, paths[source])
            if note.id in claimed:
                owner = mask_uri(claimed[note.id])
                raise ValidationError(f"conflicting note IDs for {owner} and {mask_uri(source)}", field="links")
            claimed[note.id] = source
    for source, note in result.items():
        path = casefold(normalize_text(paths[source]))
        exact[path].add(note.id)
        files[path.rsplit("/", 1)[-1]].add(note.id)
        for key in [note.name, *note.aliases]:
            names[casefold(normalize_text(key))].add(note.id)

    note_type = canonical_entity_type("Note", schema)
    missing: dict[str, set[str]] = defaultdict(set)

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
        missing[eid].add(stem)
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
