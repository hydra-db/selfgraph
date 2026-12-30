import { posix } from "node:path";
import { FENCE, FENCE_END, HEADING, LIST, withoutClosing } from "../chunking.js";
import { maskUri, ValidationError } from "../errors.js";
import { stem as exportStem } from "../export.js";
import { canonicalEntityId, contentHash, entityId, normalizeRelType, normalizeText } from "../ids.js";
import { casefold } from "../internal/casefold.js";
import { loads } from "../internal/json.js";
import { MARK_CLASS } from "../internal/marks.js";
import { cpLen, PY_WS_CLASS, pyStrip, utf8 } from "../internal/py.js";
import { ALNUM_CLASS, lower, upper, WORD_CLASS } from "../internal/unicode.js";
import * as m from "../models.js";
import * as ops from "../ops.js";
import { canonicalEntityRef, canonicalEntityType, type ParsedSchema } from "../schema.js";
import { hasControl, requireStr } from "../validate.js";

const BREAK =
  /^ {0,3}(?:([-_*])(?: *\1){2,} *|(?:<!--|%%|<\/?(?:address|article|aside|base|basefont|blockquote|body|dd|caption|center|col|colgroup|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|pre|script|search|section|style|summary|table|tbody|td|textarea|tfoot|th|thead|title|tr|track|ul)(?=[ />]|$)).*)$/is;
const DEEP = new RegExp(`^ {4,}${FENCE.source.slice(1)}`);
const QUOTE = /^ {0,3}> ?/;
const ITEM = new RegExp(`${QUOTE.source}|^ *${LIST.source.slice(1)}(?: {1,4}(?=[^ ])| |$)`);
const LINK = /(?<![\\`])(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|(?<![\\!])\[\[([^[\]\n]+)\]\]/g;
const MARKER = new RegExp(`${LINK.source}|(?<!\\\\)(?:<!--.*?-->|%%.*?%%|(<!--|%%).*$)`, "gs");
const LEAD = new RegExp(`^[${PY_WS_CLASS}]+`, "u");
const TRAIL = new RegExp(`(?<![${PY_WS_CLASS}])[${PY_WS_CLASS}]+$`, "u");
const BOUNDARY = new RegExp(`(?<=[.!?])(?<!(?<![${WORD_CLASS}])(?:Dr|Mr|Ms|Mrs|Prof)\\.)[${PY_WS_CLASS}]+`, "giu");
const TYPED = new RegExp(`^[${PY_WS_CLASS}]*([${ALNUM_CLASS}][${WORD_CLASS}${MARK_CLASS}]*)[${PY_WS_CLASS}]+$`, "u");
const QUOTED = /"(?:\\.|[^"\\\n])*"|'(?:''|[^'\n])*'/;
const COMMENT = new RegExp(`(?<![${WORD_CLASS}])(?:${QUOTED.source})|(?<!\\S)#[^\\n]*`, "gu");
const VALUE = new RegExp(`${QUOTED.source}|[^,'"\\s][^,]*`, "g");
const FIELD = /^(\w+):([^\n]*(?:\n(?:(?:[ \t\]]|-(?=[ \t]|$))[^\n]*)?)*)/gm;
const EXPORT =
  /^---\nid: ("[^\n]+")\ntype: "([^\n]+)"\n(?:aliases: \[[^\n]*\]\n)?---\n# ([^\n]+)\n(?:\n## (?:Properties|Links|Decisions)\n(?:- [^\n]*\n)+)*$/;

/** Read scalars in a field. @param raw (string): value. @param key (string): field. @return (string[]): items. */
function values(raw: string, key: string): string[] {
  const value = pyStrip(raw);
  if (key === "type" || key === "id") return /^-(?:\s|$)/.test(value) ? [""] : [value];
  if (value.startsWith("[")) return value.endsWith("]") ? (value.slice(1, -1).match(VALUE) ?? []) : [""];
  return value.split(/^[ \t]*-(?=[ \t]|$)/m).filter((v, i) => i > 0 || v);
}

/** Read note metadata. @param front (string): front matter. @param schema (ParsedSchema | null): names. @param source (string): path. @return (object): fields and warnings. */
function fields(front: string, schema: ParsedSchema | null, source: string) {
  const clean = front.replace(COMMENT, (token) => (token.startsWith("#") ? "" : token));
  const data = new Map(Array.from(clean.matchAll(FIELD), ([, key, value]) => [key, value]));
  const warnings: m.InsertWarning[] = [];
  const [aliases, tags]: [string[], string[]] = [[], []];
  let type = canonicalEntityType("Note", schema),
    given = "";
  for (const key of ["type", "id", "aliases", "tags"].filter((k) => data.has(k))) {
    for (const raw of values(data.get(key)!, key)) {
      let value = pyStrip(raw);
      if (value.startsWith('"')) value = loads(value, "");
      else if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1).replaceAll("''", "'");
      try {
        if (key === "type") {
          const candidate = canonicalEntityType(value, schema);
          ops.validateEntityIdentity(entityId(candidate, "note"), candidate, "note");
          type = candidate;
        } else if (key === "id") {
          const id = canonicalEntityId(canonicalEntityRef(value, type, schema));
          ops.placeholderIdentity(id);
          ops.requireIdMatchesType(id, type);
          given = id;
        } else if (key === "tags") {
          ops.validateEntityIdentity(entityId("Tag", value), "Tag", value);
          tags.push(value);
        } else {
          requireStr("entity alias", value);
          aliases.push(value);
        }
      } catch (err) {
        if (!(err instanceof ValidationError)) throw err;
        warnings.push({ ...m.insertWarning("front_matter_ignored", `ignored front matter ${key}`), source_id: source });
      }
    }
  }
  return { aliases, tags, type, given, warnings };
}

/** Mask comments and code, keeping the width and bullet of serialized list items. @param row (string): line. @param end (string): open comment. @param section (string): export section. @return (tuple): line and open comment. */
function visible(row: string, end: string, section: string): [string, string] {
  if (!end && section === "## Properties" && row.startsWith("- ")) {
    for (const m of row.matchAll(/: /g))
      if (loads(row.slice(m.index + 2), undefined) !== undefined) return ["- ".padEnd(cpLen(row), "."), ""];
  }
  if (!end && section === "## Links") {
    const bare = /^- \S+ [^\s[]+:\S+ (\{.*\})$/s.exec(row);
    if (bare && loads(bare[1]!, undefined) !== undefined) return ["- ".padEnd(cpLen(row), "."), ""];
    if (row.includes("]] ") && loads(row.slice(row.indexOf("]] ") + 3), undefined) !== undefined) return [row, ""];
  }
  let open = "";
  const masked = (end + row).replace(MARKER, (token, code, link, marker) => {
    open = marker ?? "";
    return code || link ? token : " ".repeat(cpLen(token));
  });
  return [masked.slice(end.length), open];
}

type FenceState = [marker: string, code: boolean, paragraph: boolean];
/** Match outer lists and quotes before opening new ones. @param row (string): line. @param stack (string[]): list padding or empty for quotes. @param next (string): next line. @param open (string): marker. @param prose (boolean): prose open. @param end (string): open comment. @return (tuple): marker, skip flag and prose state. */
function scanLine(row: string, next: string, stack: string[], open: string, prose: boolean, end: string): FenceState {
  let line = row.split("\t").reduce((s, part) => s + " ".repeat(4 - (s.length % 4)) + part);
  let depth = 0;
  for (const indent of stack) {
    const prefix = indent || QUOTE.exec(line)?.[0];
    if (!prefix || !line.replace(TRAIL, "").padEnd(prefix.length).startsWith(prefix)) break;
    line = line.slice(prefix.length);
    depth++;
  }
  const pad = /^ */.exec(open)![0];
  if (open && depth === stack.length && line.replace(TRAIL, "").padEnd(pad.length).startsWith(pad)) {
    const close = FENCE_END.exec(line.slice(pad.length))?.[1]?.startsWith(open.slice(pad.length) || open);
    return close ? ["", true, Boolean(pad)] : [open, true, false];
  }
  if (end) line = "";
  let level = depth;
  const underline = prose && depth === stack.length && /^ {0,3}(?:=+|-+) *$/.test(line);
  while (!underline && !BREAK.test(line)) {
    const prefix = ITEM.exec(line);
    if (!prefix) break;
    prose = false;
    stack[level++] = prefix[0].includes(">") ? "" : " ".repeat(prefix[0].length + Number(!prefix[0].endsWith(" ")));
    line = line.slice(prefix[0].length);
  }
  if (level > depth && !pyStrip(line) && next.replace(/[ \t]/g, "") === row.replace(/[^>]/g, "")) level--;
  const mark = FENCE.exec(line)?.[1] ?? (prose ? DEEP : /^ {4}/).exec(line.replace(TRAIL, ""))?.[0] ?? "";
  const stop = mark || underline || BREAK.test(line) || HEADING.test(line) || !pyStrip(line);
  if (!prose || stop) stack.length = level;
  return [mark, false, !stop];
}

/** Group blocks. Deep fences own their padding. Indented code ends only on dedent. @param rows (string[]): lines. @param first (number): body index. @param exported (boolean): sections. @return (array): blocks. */
function blocks(rows: string[], first: number, exported: boolean): [number, string][] {
  const parents: string[] = [];
  let [fence, comment, section]: [string, string, string] = ["", "", ""];
  const body: [number, string][] = [],
    block: [number, string][] = [];
  let offset = rows.slice(0, first).reduce((n, r) => n + cpLen(r) + 1, 0),
    paragraph = false;
  for (let [i, row] of [...rows.slice(first), ""].entries()) {
    const here = offset;
    offset += cpLen(row) + 1;
    const next = (rows[first + i + 1] ?? "").replace(TRAIL, "");
    let code = false;
    if (!comment || !paragraph || /^[ >\t]*$/.test(row.replace(TRAIL, "")))
      [fence, code, paragraph] = scanLine(row, next, parents, fence, paragraph, comment);
    if (code) continue;
    if (!fence) [row, comment] = visible(row, comment, section);
    const heading = HEADING.test(row);
    const continuation = parents.length && /^(?: {2}|\t|$)/.test(next);
    const split = BREAK.test(row) || LIST.test(row.replace(LEAD, "")) || (!pyStrip(row) && !continuation);
    if (block.length && (fence || heading || i + first === rows.length || split)) {
      body.push([block[0]![0], block.map(([, text]) => text).join("\n")]);
      block.length = 0;
    }
    if (heading) {
      section = exported ? row : "";
      body.push([here, row]);
    } else if (!fence && (block.length || pyStrip(row))) {
      block.push([here, row]);
    }
  }
  return body;
}

/** Split quotes. @param body (array): blocks. @param exported (boolean): sections. @return (Generator): quotes. */
function* quotes(body: [number, string][], exported: boolean): Generator<[number, string, boolean]> {
  let section = "";
  for (const [offset, block] of body) {
    if (exported && HEADING.test(block)) section = block;
    if (!block.includes("[[")) continue;
    const row = block.replace(LEAD, "");
    let start = offset + cpLen(block) - cpLen(row),
      cursor = 0;
    if (!LIST.test(row)) {
      const masked = row.replace(LINK, (s) => "x".repeat(s.length));
      for (const boundary of masked.matchAll(BOUNDARY)) {
        yield [start, row.slice(cursor, boundary.index), false];
        const end = boundary.index + boundary[0].length;
        start += cpLen(row.slice(cursor, end));
        cursor = end;
      }
    }
    yield [start, row.slice(cursor).replace(TRAIL, ""), section === "## Links"];
  }
}

type Reference = [string, string, string, number];
/** Read links. @param body (array): blocks. @param exported (boolean): sections. @return (Reference[]): links. */
function references(body: [number, string][], exported: boolean): Reference[] {
  const refs: Reference[] = [];
  for (const [start, quote, outgoing] of quotes(body, exported)) {
    const marker = LIST.exec(quote);
    for (const link of quote.matchAll(LINK)) {
      if (!link[2]) continue;
      const target = pyStrip(link[2].split(/\\?\||#/, 1)[0]!);
      const typed = marker && TYPED.exec(quote.slice(marker[0].length, link.index));
      const label = typed?.[1];
      const isType = label && upper(label) === label && (outgoing || lower(label) !== label);
      if (target) refs.push([isType ? label : "LINKS_TO", target, quote, start]);
      const end = link.index + link[0].length;
      if (outgoing && typed && quote.startsWith(" {", end) && loads(quote.slice(end + 1), undefined) !== undefined)
        break;
    }
  }
  return refs;
}

export interface Note extends Pick<m.ParsedExtraction["entities"][number], "name" | "type" | "aliases"> {
  id: string;
  tags: string[];
  refs: Reference[];
  warnings: m.InsertWarning[];
  exported?: boolean;
}

/** Join facts. @param note (Note): parsed note. @param source (string): ID. @param prose (m.ParsedExtraction): facts. @return (m.ParsedExtraction): both. */
export function noteFacts(note: Note, source: string, prose?: m.ParsedExtraction): m.ParsedExtraction {
  const { id, name, type, aliases } = note;
  if (id.startsWith("decision:")) return prose ?? m.parseOrThrow(m.Extraction, {}, "facts");
  const entities: m.EntityInput[] = [{ id, name, type, aliases }];
  type Edge = m.RelationInput & { evidence: m.EvidenceInput[] };
  const edges = new Map<string, Edge>();
  for (const tag of note.tags) {
    const eid = entityId("Tag", tag);
    if (edges.has(`TAGGED:${eid}`)) continue;
    entities.push({ id: eid, name: tag, type: "Tag" });
    edges.set(`TAGGED:${eid}`, { from_entity: id, type: "TAGGED", to_entity: eid, evidence: [] });
  }
  for (const [kind, target, quote, start_offset] of note.refs) {
    const key = `${kind}:${target}`;
    const edge: Edge = edges.get(key) ?? { from_entity: id, type: kind, to_entity: target, evidence: [] };
    edge.evidence.push({ source_id: source, quote, start_offset });
    edges.set(key, edge);
  }
  const relations = [...edges.values(), ...(prose?.relations ?? [])];
  const facts = { ...prose, entities: entities.concat(prose?.entities ?? []), relations };
  return m.parseOrThrow(m.Extraction, facts, "facts");
}

/** Read a note. @param text (string): Markdown. @param stem (string): filename. @param schema (ParsedSchema | null): names. @param source (string): path. @return (tuple): note and derived flag. */
function parseNote(text: string, stem: string, schema: ParsedSchema | null, source: string): [Note, boolean] {
  const rows = text.split("\n");
  const end = rows[0] === "---" ? rows.findIndex((r, i) => i > 0 && /^(?:---|\.\.\.)\s*$/.test(r)) : 0;
  const front = rows.slice(1, Math.max(0, end)).join("\n");
  const decision = /^---\nid: ("decision:[^\n]+")\nstatus: "[^\n]+"\n---\n# [^\n]+/.exec(text);
  const history = decision && loads(decision[1], "");
  if (history && source.split("/").at(-2) === "decisions")
    return [{ id: history, name: stem, type: "Note", aliases: [], tags: [], refs: [], warnings: [] }, false];
  const { aliases, tags, type, given, warnings } = fields(front, schema, source);
  let title = "";
  const match = EXPORT.exec(text);
  if (match) {
    const options = [match[3]!, `${match[3]} (${match[2]})`, loads(match[1], "")];
    const stems = options.map((s) => (hasControl(s) ? "" : normalizeText(exportStem(s))));
    const filename = normalizeText(stem);
    if (stems.includes(filename) || filename.replace(/ (?:[2-9]|[1-9][0-9]+)$/, "") === stems[2]) title = match[3]!;
  }
  const body = blocks(rows, title ? end + 2 : end > 0 ? end + 1 : 0, !!title);
  const heading = body.map(([, r]) => HEADING.exec(r)).find((m) => m?.[1] === "#" && m[2])?.[2] ?? "";
  const name = pyStrip(title || withoutClosing(heading)) || stem;
  const id = given || entityId(type, name);
  const refs = references(body, !!title);
  if (title || text.includes("<!--") || text.includes("%%")) {
    const chars = Array.from(text);
    for (const ref of refs) ref[2] = chars.slice(ref[3], ref[3] + cpLen(ref[2])).join("");
  }
  return [{ id, name, type, aliases, tags, refs, warnings, exported: !!title }, !given];
}

/** Resolve paths before file names, headings and aliases. @param sources (Map): Markdown by path. @param folder (string | null): root. @param schema (ParsedSchema | null): names. @return (Map): notes by source. */
export function notes(sources: Map<string, string>, folder: string | null, schema: ParsedSchema | null) {
  const result = new Map<string, Note>();
  const index = () => new Map<string, Set<string>>();
  const [exact, files, names, generated, missing] = [index(), index(), index(), index(), index()];
  /** Index a key. @param index (Map): lookup. @param key (string): key. @param id (string): member. @return (void): nothing. */
  function add(index: Map<string, Set<string>>, key: string, id: string) {
    index.set(key, (index.get(key) ?? new Set<string>()).add(id));
  }
  const [paths, explicit] = [new Map<string, string>(), new Map<string, string>()];
  const prefix = folder ? `${folder}/` : "";
  sources.forEach((text, source) => {
    const path = (source.startsWith(prefix) ? source.slice(prefix.length) : source).replace(/\.md$/i, "");
    try {
      const [note, derived] = parseNote(text, path.split("/").at(-1)!, schema, source);
      result.set(source, note);
      paths.set(source, path);
      if (derived) add(generated, note.id, source);
      else explicit.set(note.id, source);
    } catch (err) {
      if (err instanceof ValidationError) throw new ValidationError(`${maskUri(source)}: ${err.message}`, err);
      throw err;
    }
  });
  const claimed = new Map(explicit);
  for (const [id, group] of generated) {
    for (const source of group) {
      const note = result.get(source)!;
      if (group.size > 1 || explicit.has(id)) note.id = entityId(note.type, paths.get(source)!);
      const owner = claimed.get(note.id);
      if (owner !== undefined) {
        const message = `conflicting note IDs for ${maskUri(owner)} and ${maskUri(source)}`;
        throw new ValidationError(message, { field: "links" });
      }
      claimed.set(note.id, source);
    }
  }
  for (const [source, { id, name, aliases }] of result) {
    const path = casefold(normalizeText(paths.get(source)!));
    add(exact, path, id);
    add(files, path.split("/").at(-1)!, id);
    for (const key of [name, ...aliases]) add(names, casefold(normalizeText(key)), id);
  }
  const noteType = canonicalEntityType("Note", schema);
  /** Find a note. @param target (string): link. @param source (string): path. @return (tuple): ID and unresolved key. */
  function resolve(target: string, source: string): [string, string] {
    const relative = target.startsWith("./") || target.startsWith("../");
    if (relative) target = posix.join(posix.dirname(paths.get(source)!), target).replace(/\/$/, "");
    const key = casefold(normalizeText(target));
    const stem = key.replace(/\.md$/, "") || key;
    for (const index of relative ? [exact] : [exact, files, names]) {
      const matches = index.get(key) ?? index.get(stem);
      if (!matches) continue;
      if (matches.size > 1)
        throw new ValidationError(`ambiguous wiki link in ${maskUri(source)}, use a path`, { field: "links" });
      return [matches.values().next().value!, ""];
    }
    const id = entityId(noteType, stem);
    add(missing, id, stem);
    return [id, stem];
  }
  const targets = new Map<Reference, [string, string]>();
  for (const [source, note] of result) for (const ref of note.refs) targets.set(ref, resolve(ref[1], source));
  result.forEach((note, source) => {
    try {
      if (!note.id.startsWith("decision:")) ops.validateEntityIdentity(note.id, note.type, note.name);
      note.refs = note.refs.flatMap((ref): Reference[] => {
        const [kind, , quote, start] = ref;
        let [id, key] = targets.get(ref)!;
        if (key) {
          if (note.exported && quote.startsWith("- [[decisions/")) return [];
          if (missing.get(id)!.size > 1 || claimed.has(id)) id += `/${contentHash(utf8(key))}`;
          while (claimed.has(id)) id += "/wiki";
          ops.placeholderIdentity(id);
        }
        if (id.startsWith("decision:")) return [];
        if (!ops.isRelationType(normalizeRelType(kind))) {
          const warning = m.insertWarning("dropped_reserved_relation", "reserved relation type replaced with LINKS_TO");
          note.warnings.push({ ...warning, source_id: source });
          return [["LINKS_TO", id, quote, start]];
        }
        return [[kind, id, quote, start]];
      });
    } catch (err) {
      if (err instanceof ValidationError) throw new ValidationError(`${maskUri(source)}: ${err.message}`, err);
      throw err;
    }
  });
  return result;
}
