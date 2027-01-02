import { FENCE, FENCE_END, HEADING, LIST } from "../chunking.js";
import { loads } from "../internal/json.js";
import { MARK_CLASS } from "../internal/marks.js";
import { cpLen, PY_WS_CLASS, pyStrip } from "../internal/py.js";
import { ALNUM_CLASS, lower, upper, WORD_CLASS } from "../internal/unicode.js";

const BREAK =
  /^ {0,3}(?:([-_*])(?: *\1){2,} *|<\/?(?:address|article|aside|base|basefont|blockquote|body|dd|caption|center|col|colgroup|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|pre|script|search|section|style|summary|table|tbody|td|textarea|tfoot|th|thead|title|tr|track|ul)(?=[ />]|$).*)$/is;
const DEEP = new RegExp(`^ {4,}${FENCE.source.slice(1)}`);
const QUOTE = /^ {0,3}> ?/;
const ITEM = new RegExp(`${QUOTE.source}|${LIST.source}(?: {1,4}(?=[^ ])|[ \\t]|$)|^ {0,3}\\[\\^[^\\]]+\\]: *`);
const LINK = /(?<![\\!])\[\[([^[\]\n\0]+)\]\]/g;
const SPAN =
  /(?<!\\)\||`+|<!--|--!?>|%%|<\/(pre|code|script)[ \t\n\v\f\r]*>|<(?:pre|code|script)(?=[ \t\n\v\f\r/>]|$)/gi;
const MARKER = new RegExp(
  LINK.source + /|(?<![\\`])`+|(?<!\\)(?:<!--|%%|<(?:pre|code|script)(?=[ \t\n\v\f\r/>]|$))/.source,
  "gi",
);
const ESCAPED_PAIRS = /(?<!\\)(?:\\\\)+(?=\[\[|`|<!--|%%|<)/g;
const LEAD = new RegExp(`^[${PY_WS_CLASS}]+`, "u");
const TRAIL = new RegExp(`(?<![${PY_WS_CLASS}])[${PY_WS_CLASS}]+$`, "u");
const BOUNDARY = new RegExp(
  `(?<=[.!?])(?<!(?<![${WORD_CLASS}])(?:[Dd][Rr]|[Mm](?:[Rr][Ss]?|[Ss])|[Pp][Rr][Oo][Ff])\\.)[${PY_WS_CLASS}]+`,
  "gu",
);
const TYPED = new RegExp(`^[${PY_WS_CLASS}]*([${ALNUM_CLASS}][${WORD_CLASS}${MARK_CLASS}]*)[${PY_WS_CLASS}]+$`, "u");

/** Inspect the content inside quote and list prefixes. @param row (string): source line. @return (object): block boundaries. */
function container(row: string) {
  let line = pyStrip(row),
    depth = 0,
    item = false;
  for (let prefix = ITEM.exec(line); prefix; prefix = ITEM.exec(line)) {
    if (prefix[0].startsWith(">")) depth++;
    else item = true;
    line = line.slice(prefix[0].length).replace(LEAD, "");
  }
  const separate = !line || HEADING.test(line) || FENCE.test(line) || /^=+$/.test(line);
  return { line, depth, item, separate };
}

/** Identify rows in tables without outer pipes. @param content (array): parsed rows. @return (Set): row numbers. */
function tableRows(content: ReturnType<typeof container>[]) {
  const tables = new Set<number>();
  for (const [i, { line, depth }] of content.entries()) {
    const prev = content[i - 1];
    if (!line.includes("|") || prev?.depth !== depth) continue;
    if (tables.has(i - 1)) tables.add(i);
    else if (prev.line.includes("|") && line.includes("-") && /^[ |:\t-]+$/.test(line)) tables.add(i - 1).add(i);
  }
  return tables;
}

/** Index the next closer in each block. Keep block markup separate from inline spans. @param rows (string[]): lines. @return (Map): source ranges in UTF-16 units. */
function spanEnds(rows: string[]): Map<number, number> {
  const size = rows.reduce((total, row) => total + row.length + 1, 0);
  let offset = size,
    deeper = 0,
    blank = size;
  const block = new Map<string, number>(),
    document = new Map<string, number>(),
    ends = new Map<number, number>();
  /** Record the next matching delimiter. @param token (RegExpExecArray): marker. @param lead (number): first character. @return (void): updates the index. */
  function indexToken(token: RegExpExecArray, lead: number) {
    const at = offset + token.index,
      after = at + token[0].length;
    let key = token[0].toLowerCase();
    if (token[1] || key.startsWith("--")) {
      key = token[1] ? `<${token[1].toLowerCase()}` : "<!--";
      block.set(key, after);
      document.set(key, after);
      return;
    }
    const startsBlock = token.index === lead && ["<!--", "%%", "<pre", "<script"].includes(key);
    const close = startsBlock ? (document.get(key) ?? size) : block.get(key);
    if (close !== undefined) ends.set(at, close);
    if (key.startsWith("`") || key === "%%") block.set(key, after);
    if (key === "%%") document.set(key, after);
  }
  const content = rows.map(container);
  const tables = tableRows(content);
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    offset -= row.length + 1;
    const { line, depth, item, separate: boundary } = content[i]!;
    const prev = content[i - 1];
    const table = tables.has(i) || line.startsWith("|");
    const separate = boundary || table;
    if (separate || deeper > depth) block.clear();
    const lead = row.replace(TRAIL, "").length - line.length;
    if (!line) blank = offset;
    else if (line.toLowerCase() === "<code>") {
      const newBlock = !prev || prev.separate || BREAK.test(prev.line);
      if (item || newBlock || depth > prev.depth) ends.set(offset + lead, blank);
    }
    for (const token of [...row.matchAll(SPAN)].reverse()) {
      if (table && token[0] === "|") block.clear();
      else indexToken(token, lead);
    }
    if (separate || item || (BREAK.test(line) && !line.startsWith("</"))) block.clear();
    deeper = depth;
  }
  return ends;
}

/** Mask spans across lines. @param row (string): line. @param offset (number): start. @param end (number): hidden until. @param mask (string): NUL for code, space otherwise. @param spans (Map): ranges. @return (tuple): line, end and mask. */
function visible(row: string, offset: number, end: number, mask: string, spans: Map<number, number>) {
  row = row.replace(ESCAPED_PAIRS, (s) => "\0".repeat(s.length));
  let pos = Math.max(0, end - offset);
  let output = mask.repeat(cpLen(row.slice(0, pos)));
  MARKER.lastIndex = pos;
  for (let token = MARKER.exec(row); token; token = MARKER.exec(row)) {
    const close = spans.get(offset + token.index);
    if (token[1] || close === undefined) continue;
    [end, mask] = [close, token[0].startsWith("`") ? "\0" : " "];
    output += row.slice(pos, token.index);
    pos = MARKER.lastIndex = Math.min(row.length, end - offset);
    output += mask.repeat(cpLen(row.slice(token.index, pos)));
  }
  return [output + row.slice(pos), end > offset + row.length + 1 ? end : 0, mask] as const;
}

/** Read exported list items literally. @param rows (string[]): lines. @param first (number): body index. @return (Block[]): items. */
function exportBlocks(rows: string[], first: number): Block[] {
  const result: Block[] = [];
  let section = "",
    offset = 0;
  for (const [i, row] of rows.entries()) {
    if (i >= first && row.startsWith("## ")) section = row;
    if (section && row.startsWith("- ") && !exportData(row, section))
      result.push([offset, row, section === "## Links"]);
    offset += cpLen(row) + 1;
  }
  return result;
}

/** Skip serialized values. @param row (string): line. @param section (string): export heading. @return (boolean): data. */
function exportData(row: string, section: string): boolean {
  if (section === "## Properties" && row.startsWith("- "))
    return [...row.matchAll(/: /g)].some((m) => loads(row.slice(m.index + 2), undefined) !== undefined);
  const bare = section === "## Links" && /^- \S+ [^\s[]+:\S+ (\{.*\})$/s.exec(row);
  return !!bare && loads(bare[1], undefined) !== undefined;
}

/** A quote has no padding and a footnote continues at four spaces. @param prefix (string): item marker. @return (string): padding. */
function continuationIndent(prefix: string) {
  if (prefix.trimStart().startsWith(">")) return "";
  if (prefix.includes("[^")) return "    ";
  return " ".repeat(prefix.length + Number(!prefix.endsWith(" ")));
}

type FenceState = [marker: string, code: boolean, paragraph: boolean, hidden: number];
type Block = [offset: number, text: string, outgoing: boolean];
/** Match outer lists and quotes before opening new ones. @param row (string): line. @param stack (string[]): list padding or empty for quotes. @param next (string): next line. @param open (string): marker. @param prose (boolean): prose open. @param end (number): hidden until. @return (tuple): fence, skip flag, prose and masking state. */
function scanLine(row: string, next: string, stack: string[], open: string, prose: boolean, end: number): FenceState {
  let [depth, line] = [0, row.split("\t").reduce((s, part) => s + " ".repeat(4 - (s.length % 4)) + part)];
  for (const indent of stack) {
    const prefix = indent || QUOTE.exec(line)?.[0];
    if (!prefix || !line.replace(TRAIL, "").padEnd(prefix.length).startsWith(prefix)) break;
    line = line.slice(prefix.length);
    depth++;
  }
  const pad = /^ */.exec(open)![0];
  if (open && depth === stack.length && line.replace(TRAIL, "").padEnd(pad.length).startsWith(pad)) {
    const close = FENCE_END.exec(line.slice(pad.length))?.[1]?.startsWith(open.slice(pad.length) || open);
    return close ? ["", true, Boolean(pad), 0] : [open, true, false, 0];
  }
  if (depth !== stack.length) end = 0;
  if (end) line = "";
  let level = depth;
  const underline = prose && depth === stack.length && /^ {0,3}(?:=+|-+) *$/.test(line);
  while (!underline && !BREAK.test(line)) {
    const prefix = ITEM.exec(line);
    if (!prefix) break;
    prose = false;
    stack[level++] = continuationIndent(prefix[0]);
    line = line.slice(prefix[0].length);
  }
  if (level > depth && !pyStrip(line) && next.replace(/[ \t]/g, "") === row.replace(/[^>]/g, "")) level--;
  const mark = FENCE.exec(line)?.[1] ?? (prose ? DEEP : /^ {4}/).exec(line.replace(TRAIL, ""))?.[0] ?? "";
  const content = pyStrip(line);
  const codeTag = !prose && content.toLowerCase() === "<code>";
  const stop =
    mark || underline || BREAK.test(line) || HEADING.test(line) || !content || codeTag || /^(?:<!--|%%)/.test(content);
  if (!prose || stop) stack.length = level;
  return [mark, false, !stop, end];
}

/** Group blocks. Deep fences own their padding. Indented code ends only on dedent. @param rows (string[]): lines. @param first (number): body index. @param exported (boolean): sections. @return (array): blocks. */
function blocks(rows: string[], first: number, exported: boolean): Block[] {
  if (exported) return exportBlocks(rows, first);
  let [fence, hidden, mask] = ["", 0, " "];
  const spans = spanEnds(rows);
  let units = rows.slice(0, first).reduce((n, r) => n + r.length + 1, 0);
  const [parents, body, block]: [string[], Block[], [number, string][]] = [[], [], []];
  let [offset, paragraph] = [rows.slice(0, first).reduce((n, r) => n + cpLen(r) + 1, 0), false];
  for (let [i, row] of [...rows.slice(first), ""].entries()) {
    const here = offset,
      at = units;
    units += row.length + 1;
    offset += cpLen(row) + 1;
    const next = (rows[first + i + 1] ?? "").replace(TRAIL, "");
    let code = false;
    if (!hidden || !paragraph || /^[ >\t]*$/.test(row.replace(TRAIL, "")))
      [fence, code, paragraph, hidden] = scanLine(row.replace(/\r$/, ""), next, parents, fence, paragraph, hidden);
    if (code) continue;
    if (!fence) [row, hidden, mask] = visible(row, at, hidden, mask, spans);
    const heading = HEADING.test(row);
    const continuation = parents.length && /^(?: {2}|\t|$)/.test(next);
    const split =
      BREAK.test(row.replace(/\r$/, "")) ||
      (pyStrip(row) ? LIST.test(rows[first + i]!.replace(LEAD, "")) : !continuation);
    if (block.length && (fence || heading || i + first === rows.length || split)) {
      body.push([block[0]![0], block.map(([, text]) => text).join("\n"), false]);
      block.length = 0;
    }
    if (heading) {
      body.push([here, row, false]);
    } else if (!fence && (block.length || pyStrip(row))) block.push([here, row]);
  }
  return body;
}

/** Split prose at sentence boundaries. @param body (array): blocks. @return (Generator): quotes. */
function* quotes(body: Block[]): Generator<Block> {
  for (const [offset, block, outgoing] of body) {
    if (!block.includes("[[")) continue;
    const row = block.replace(LEAD, "");
    let [start, cursor] = [offset + cpLen(block) - cpLen(row), 0];
    if (!LIST.test(row)) {
      const masked = row.replace(LINK, (s) => "x".repeat(s.length));
      for (const boundary of masked.matchAll(BOUNDARY)) {
        yield [start, row.slice(cursor, boundary.index), false];
        const end = boundary.index + boundary[0].length;
        start += cpLen(row.slice(cursor, end));
        cursor = end;
      }
    }
    yield [start, row.slice(cursor).replace(TRAIL, ""), outgoing];
  }
}

type Reference = [kind: string, target: string, quote: string, start: number];
/** Read links. @param body (array): blocks. @param text (string): source. @return (Reference[]): links. */
function references(body: Block[], text: string): Reference[] {
  const [chars, refs]: [string[], Reference[]] = [Array.from(text), []];
  for (const [start, quote, outgoing] of quotes(body)) {
    const [marker, length] = [LIST.exec(quote), cpLen(quote)];
    let [cursor, offset] = [0, 0];
    for (const link of quote.matchAll(LINK)) {
      const target = pyStrip(link[1].split(/\\?\||#/, 1)[0]!);
      const label = marker && !cursor && TYPED.exec(quote.slice(marker[0].length, link.index))?.[1];
      const isType = label && upper(label) === label && (outgoing || lower(label) !== label);
      offset += cpLen(quote.slice(cursor, link.index));
      cursor = link.index;
      const left = length > 160 ? Math.max(0, offset - 32) : 0;
      const right = length > 160 ? Math.min(length, offset + cpLen(link[0]) + 32) : length;
      const evidence = chars.slice(start + left, start + right).join("");
      if (target) refs.push([isType ? label : "LINKS_TO", target, evidence, start + left]);
      const end = link.index + link[0].length;
      if (outgoing && label && quote.startsWith(" {", end) && loads(quote.slice(end + 1), undefined) !== undefined)
        break;
    }
  }
  return refs;
}

export { blocks, references };
