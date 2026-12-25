import { posix } from "node:path";
import { CLOSING, FENCE, FENCE_END, HEADING, LIST } from "../chunking.js";
import { maskUri, ValidationError } from "../errors.js";
import { stem as exportStem } from "../export.js";
import { canonicalEntityId, contentHash, entityId, normalizeRelType, normalizeText } from "../ids.js";
import { casefold } from "../internal/casefold.js";
import { MARK_CLASS } from "../internal/marks.js";
import { cpLen, PY_WS_CLASS, pyStrip, utf8 } from "../internal/py.js";
import { ALNUM_CLASS, lower, upper, WORD_CLASS } from "../internal/unicode.js";
import { EntityInput, type EvidenceInput, Extraction, type ParsedExtraction, parseOrThrow } from "../models.js";
import * as ops from "../ops.js";
import { canonicalEntityRef, canonicalEntityType, type ParsedSchema } from "../schema.js";

const LINK = /(?<![\\`])(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|(?<![\\!])\[\[([^[\]\n]+)\]\]/g;
const MARKER = new RegExp(`${LINK.source}|(?<!\\\\)(<!--|%%)`, "g");
const LEAD = new RegExp(`^[${PY_WS_CLASS}]+`, "u");
const TRAIL = new RegExp(`[${PY_WS_CLASS}]+$`, "u");
const BOUNDARY = new RegExp(`(?<=[.!?])(?<!(?<![${WORD_CLASS}])(?:Dr|Mr|Ms|Mrs|Prof)\\.)[${PY_WS_CLASS}]+`, "giu");
const TYPED = new RegExp(`^[${PY_WS_CLASS}]*([${ALNUM_CLASS}][${WORD_CLASS}${MARK_CLASS}]*)[${PY_WS_CLASS}]+$`, "u");
const VALUE = /"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^,'"\s][^,]*/g;

/** Unquote a scalar. @param value (string): front matter. @return (string): text. */
function scalar(value: string): string {
  if (value.startsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value.startsWith("'") && value.endsWith("'") ? value.slice(1, -1).replaceAll("''", "'") : value;
}

/** Read note metadata. @param rows (string[]): front matter. @return (Record): strings by field. */
function fields(rows: string[]): Record<string, string[]> {
  const result: Record<string, string[]> = Object.create(null);
  let key = "";
  for (const row of rows) {
    const item = pyStrip(row);
    if (!item || item.startsWith("#")) continue;
    if (item.startsWith("- ") && ["aliases", "tags"].includes(key)) {
      result[key]!.push(scalar(pyStrip(item.slice(2))));
      continue;
    }
    if (LEAD.test(row)) continue;
    const [field, ...rest] = row.split(":");
    key = field!;
    const value = pyStrip(rest.join(":"));
    if (["aliases", "tags"].includes(key) && value.startsWith("[")) {
      if (!value.endsWith("]")) throw new ValidationError(`unclosed ${key} list in front matter`, { field: "links" });
      const items = value.slice(1, -1).match(VALUE) ?? [];
      const values = items.map((item) => pyStrip(item)).filter(Boolean);
      result[key] = values.map(scalar);
    } else if (["type", "id", "aliases", "tags"].includes(key)) {
      result[key] = value ? [scalar(value)] : [];
    }
  }
  return result;
}

/** Mask comments and code, keeping the width and bullet of serialized list items. @param row (string): line. @param end (string): closer. @param fresh (boolean): new block. @param section (string): export section. @return (tuple): line and closer. */
function visible(row: string, end: string, fresh: boolean, section: string | false): [string, string] {
  if (!end && fresh && /^(?: {4}|\t)/.test(row) && !LIST.test(row.replace(LEAD, ""))) return ["", ""];
  if (!end && section === "## Properties" && row.startsWith("- ")) {
    for (const m of row.matchAll(/: /g))
      if (serialized(row.slice(m.index + 2))) return ["- ".padEnd(cpLen(row), "."), ""];
  }
  if (!end && section === "## Links") {
    const bare = /^- \S+ [^\s[]+:\S+ (\{.*\})$/s.exec(row);
    if (bare && serialized(bare[1]!)) return ["- ".padEnd(cpLen(row), "."), ""];
    if (row.includes("]] ") && serialized(row.slice(row.indexOf("]] ") + 3))) return [row, ""];
  }
  if (!end && !row.includes("<!--") && !row.includes("%%")) return [row, ""];
  return maskComments(row, end);
}

/** Skip comment bodies literally. @param row (string): line. @param end (string): closer. @return (tuple): line and closer. */
function maskComments(row: string, end: string): [string, string] {
  const parts: string[] = [];
  let start = 0;
  while (start < row.length) {
    let pos = start;
    if (!end) {
      MARKER.lastIndex = start;
      let token = MARKER.exec(row);
      while (token && !token[3]) token = MARKER.exec(row);
      if (!token) break;
      parts.push(row.slice(start, token.index));
      start = token.index;
      pos = MARKER.lastIndex;
      end = token[3] === "<!--" ? "-->" : "%%";
    }
    const close = row.indexOf(end, pos);
    if (close < 0) break;
    pos = close + end.length;
    parts.push(" ".repeat(cpLen(row.slice(start, pos))));
    start = pos;
    end = "";
  }
  parts.push(end ? " ".repeat(cpLen(row.slice(start))) : row.slice(start));
  return [parts.join(""), end];
}

/** Check exported data. @param value (string): property JSON. @return (boolean): whether it parsed. */
function serialized(value: string): boolean {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

/** Keep list continuations. @param first (string): first line. @param row (string): line. @param following (string): next. @return (boolean): split. */
function breaks(first: string, row: string, following: string) {
  if (pyStrip(row)) return LIST.test(row.replace(LEAD, ""));
  return !((!pyStrip(following) || /^(?: {2}|\t)/.test(following)) && LIST.test(first.replace(LEAD, "")));
}

/** Match fences at the same quote depth and list indentation. @param row (string): row. @param indents (number[]): stack of list content columns. @param fence (string): quoted marker. @return (string): active marker. */
function fenceState(row: string, indents: number[], fence: string): string {
  const prefix = /^(?: {0,3}> ?)*/.exec(row)![0];
  const quote = prefix.replaceAll(" ", "");
  const line = row.slice(prefix.length).replaceAll("\t", "    ");
  const spaces = /^ */.exec(line)![0].length;
  if (fence) {
    const indent = indents.at(-1)!;
    const close = FENCE_END.exec(line.slice(indent))?.[1];
    return spaces >= indent && close && (quote + close).startsWith(fence) ? "" : fence;
  }
  if (pyStrip(line)) while (spaces < indents.at(-1)!) indents.pop();
  const item = LIST.exec(line.slice(spaces));
  if (item) indents.push(spaces + item[0].length + 1);
  const mark = FENCE.exec(line.slice(indents.at(-1)))?.[1];
  return mark ? quote + mark : "";
}

/** Group blocks. @param rows (string[]): lines. @param first (number): body index. @param exported (boolean): sections. @return (array): blocks. */
function blocks(rows: string[], first: number, exported: boolean): [number, string][] {
  const indents = [0];
  let fence = "",
    comment = "",
    section = "";
  const body: [number, string][] = [],
    block: [number, string][] = [];
  let offset = 0;
  for (let [i, row] of [...rows, ""].entries()) {
    const here = offset;
    offset += cpLen(row) + 1;
    if (i < first) continue;
    const inside = fence;
    if (!comment) fence = fenceState(row, indents, fence);
    if (inside) continue;
    if (!fence) [row, comment] = visible(row, comment, !block.length && indents.length === 1, exported && section);
    const heading = HEADING.test(row);
    if (block.length && (fence || heading || i === rows.length || breaks(block[0]![1], row, rows[i + 1] ?? ""))) {
      body.push([block[0]![0], block.map(([, text]) => text).join("\n")]);
      block.length = 0;
    }
    if (heading) {
      section = row;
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
    if (section === "## Decisions" && /^- \[\[decisions\/[^\]]+\]\]$/.test(block.replace(TRAIL, ""))) continue;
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
      if (outgoing && typed && quote.startsWith(" {", end) && serialized(quote.slice(end + 1))) break;
    }
  }
  return refs;
}

export interface Note {
  id: string;
  name: string;
  type: string;
  aliases: string[];
  tags: string[];
  refs: Reference[];
}

/** Join facts. @param note (Note): parsed note. @param source (string): ID. @param prose (ParsedExtraction): facts. @return (ParsedExtraction): both. */
export function noteFacts(note: Note, source: string, prose?: ParsedExtraction): ParsedExtraction {
  const { id, name, type, aliases } = note;
  if (id.startsWith("decision:")) return prose ?? parseOrThrow(Extraction, {}, "facts");
  const entities: EntityInput[] = [{ id, name, type, aliases }];
  const edges = new Map<string, { from_entity: string; type: string; to_entity: string; evidence: EvidenceInput[] }>();
  for (const tag of note.tags) {
    const eid = entityId("Tag", tag);
    const key = `TAGGED:${eid}`;
    if (!edges.has(key)) {
      entities.push({ id: eid, name: tag, type: "Tag" });
      edges.set(key, { from_entity: id, type: "TAGGED", to_entity: eid, evidence: [] });
    }
  }
  for (const [kind, target, quote, start_offset] of note.refs) {
    const key = `${kind}:${target}`;
    const edge = edges.get(key) ?? { from_entity: id, type: kind, to_entity: target, evidence: [] as EvidenceInput[] };
    edge.evidence.push({ source_id: source, quote, start_offset });
    edges.set(key, edge);
  }
  const relations = [...edges.values(), ...(prose?.relations ?? [])];
  return parseOrThrow(Extraction, { ...prose, entities: entities.concat(prose?.entities ?? []), relations }, "facts");
}

/** Read a note. @param text (string): Markdown. @param stem (string): filename. @param schema (ParsedSchema | null): names. @return (tuple): note and derived flag. */
function parseNote(text: string, stem: string, schema: ParsedSchema | null): [Note, boolean] {
  const rows = text.split("\n");
  const end = rows[0] === "---" ? rows.findIndex((r, i) => i > 0 && (r === "---" || r === "...")) : 0;
  const data = fields(rows.slice(1, Math.max(0, end)));
  const exported = !!(data.id?.length && data.type?.length);
  let first = end > 0 ? end + 1 : 0;
  while (first < rows.length && !pyStrip(rows[first]!)) first++;
  let title = "";
  if (exported && rows[first]?.startsWith("# ")) {
    const raw = rows[first]!.slice(2);
    const options = [raw, `${raw} (${data.type![0]})`, data.id![0]!];
    const stems = options.map((option) => normalizeText(exportStem(option)));
    const filename = normalizeText(stem);
    if (stems.includes(filename) || filename.replace(/ (?:[2-9]|[1-9][0-9]+)$/, "") === stems[2]) {
      title = raw;
      first++;
    }
  }
  const body = blocks(rows, first, exported);
  if (!title) title = body.map(([, r]) => HEADING.exec(r)).find((m) => m?.[1] === "#" && m[2])?.[2] ?? "";
  const name = pyStrip(exported ? title : title.replace(CLOSING, "")) || stem;
  const { aliases = [], tags = [] } = data;
  const declared = data.type?.[0] ?? "Note";
  const given = data.id?.length ? canonicalEntityId(data.id[0]) : "";
  if (declared === "Note" && given.startsWith("decision:"))
    return [{ id: given, name, type: declared, aliases, tags, refs: [] }, false];
  const type = canonicalEntityType(declared, schema);
  const id = given ? canonicalEntityRef(given, type, schema) : entityId(type, name);
  parseOrThrow(EntityInput, { id, type, name, aliases }, "entity");
  ops.requireIdMatchesType(id, type);
  for (const tag of tags) ops.validateEntityIdentity(entityId("Tag", tag), "Tag", tag);
  const refs = references(body, exported);
  if (exported || text.includes("<!--") || text.includes("%%")) {
    const chars = Array.from(text);
    for (const ref of refs) ref[2] = chars.slice(ref[3], ref[3] + cpLen(ref[2])).join("");
  }
  return [{ id, name, type, aliases, tags, refs }, !given];
}

/** Resolve paths before file names, headings and aliases. @param sources (Map): Markdown by path. @param folder (string | null): root. @param schema (ParsedSchema | null): names. @return (Map): notes by source. */
export function notes(sources: Map<string, string>, folder: string | null, schema: ParsedSchema | null) {
  const result = new Map<string, Note>();
  const exact = new Map<string, Set<string>>(),
    files = new Map<string, Set<string>>(),
    names = new Map<string, Set<string>>();
  /** Index a key. @param index (Map): lookup. @param key (string): key. @param id (string): member. @return (void): nothing. */
  function add(index: Map<string, Set<string>>, key: string, id: string) {
    index.set(key, (index.get(key) ?? new Set<string>()).add(id));
  }
  const paths = new Map<string, string>(),
    generated = new Map<string, Set<string>>(),
    explicit = new Map<string, string>();
  for (const [source, text] of sources) {
    let path = source.replace(/\.md$/i, "");
    if (folder && path.startsWith(`${folder}/`)) path = path.slice(folder.length + 1);
    const stem = path.split("/").at(-1)!;
    try {
      const [note, derived] = parseNote(text, stem, schema);
      result.set(source, note);
      paths.set(source, path);
      if (derived) add(generated, note.id, source);
      else explicit.set(note.id, source);
    } catch (err) {
      if (err instanceof ValidationError) throw new ValidationError(`${maskUri(source)}: ${err.message}`, err);
      throw err;
    }
  }
  const claimed = new Map(explicit);
  for (const [id, group] of generated) {
    for (const source of group) {
      const note = result.get(source)!;
      if (group.size > 1 || explicit.has(id)) note.id = entityId(note.type, paths.get(source)!);
      if (claimed.has(note.id))
        throw new ValidationError(`conflicting note IDs for ${maskUri(claimed.get(note.id)!)} and ${maskUri(source)}`, {
          field: "links",
        });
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
  const missing = new Map<string, Set<string>>();
  /** Find a note. @param target (string): link. @param source (string): path. @return (tuple): ID and unresolved key. */
  function resolve(target: string, source: string): [string, string] {
    const relative = target.startsWith("./") || target.startsWith("../");
    if (relative) target = posix.join(posix.dirname(paths.get(source)!), target).replace(/\/$/, "");
    const key = casefold(normalizeText(target));
    const stem = key.replace(/\.md$/, "") || key;
    for (const index of relative ? [exact] : [exact, files, names]) {
      const matches = index.get(key) ?? index.get(stem);
      if (!matches) continue;
      if (matches.size > 1) {
        const message = `ambiguous wiki link in ${maskUri(source)}, use a path`;
        throw new ValidationError(message, { field: "links" });
      }
      return [matches.values().next().value!, ""];
    }
    const id = entityId(noteType, stem);
    add(missing, id, stem);
    return [id, stem];
  }
  const targets = new Map<Reference, [string, string]>();
  result.forEach((note, source) => {
    for (const ref of note.refs) targets.set(ref, resolve(ref[1], source));
  });
  result.forEach((note, source) => {
    if (note.type === "Note" && note.id.startsWith("decision:")) return;
    try {
      ops.validateEntityIdentity(note.id, note.type, note.name);
      note.refs = note.refs.flatMap((ref): Reference[] => {
        const [kind, , quote, start] = ref;
        let [id, key] = targets.get(ref)!;
        if (key) {
          if (missing.get(id)!.size > 1 || claimed.has(id)) id += `/${contentHash(utf8(key))}`;
          while (claimed.has(id)) id += "/wiki";
          ops.placeholderIdentity(id);
        }
        if (id.startsWith("decision:")) return [];
        ops.rejectReservedRelType(normalizeRelType(kind), kind);
        return [[kind, id, quote, start]];
      });
    } catch (err) {
      if (err instanceof ValidationError) throw new ValidationError(`${maskUri(source)}: ${err.message}`, err);
      throw err;
    }
  });
  return result;
}
