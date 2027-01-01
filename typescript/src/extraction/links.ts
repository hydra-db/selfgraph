import { FENCE, FENCE_END, HEADING, LIST } from "../chunking.js";
import { loads } from "../internal/json.js";
import { MARK_CLASS } from "../internal/marks.js";
import { cpLen, PY_WS_CLASS, pyStrip } from "../internal/py.js";
import { ALNUM_CLASS, lower, upper, WORD_CLASS } from "../internal/unicode.js";

const BREAK =
  /^ {0,3}(?:([-_*])(?: *\1){2,} *|(?:<!--|%%|<\/?(?:address|article|aside|base|basefont|blockquote|body|dd|caption|center|col|colgroup|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|pre|script|search|section|style|summary|table|tbody|td|textarea|tfoot|th|thead|title|tr|track|ul)(?=[ />]|$)).*)$/is;
const DEEP = new RegExp(`^ {4,}${FENCE.source.slice(1)}`);
const QUOTE = /^ {0,3}> ?/;
const ITEM = new RegExp(`${QUOTE.source}|^ *${LIST.source.slice(1)}(?: {1,4}(?=[^ ])| |$)`);
const LINK = /(?<![\\!])\[\[([^[\]\n\0]+)\]\]/g;
const INLINE = new RegExp(LINK.source + /|(?<![\\`])(`+)/.source, "g");
const MARKER = new RegExp(`${INLINE.source}|(?<!\\\\)(?:<!--.*?-->|%%.*?%%|(<!--|%%).*$)`, "gs");
const LEAD = new RegExp(`^[${PY_WS_CLASS}]+`, "u");
const TRAIL = new RegExp(`(?<![${PY_WS_CLASS}])[${PY_WS_CLASS}]+$`, "u");
const BOUNDARY = new RegExp(`(?<=[.!?])(?<!(?<![${WORD_CLASS}])(?:Dr|Mr|Ms|Mrs|Prof)\\.)[${PY_WS_CLASS}]+`, "giu");
const TYPED = new RegExp(`^[${PY_WS_CLASS}]*([${ALNUM_CLASS}][${WORD_CLASS}${MARK_CLASS}]*)[${PY_WS_CLASS}]+$`, "u");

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
  if (!end && !/<!--|%%/.test(row)) return [row, ""];
  const [masked, opened] = mask(end + row, MARKER);
  return [masked.slice(end.length), opened];
}

/** Pair equal backtick runs before scanning left to right. @param text (string): input. @param pattern (RegExp): tokens. @return (tuple): masked text and open comment. */
function mask(text: string, pattern: RegExp): [string, string] {
  const [previous, closes] = [new Map<number, number>(), new Map<number, number>()];
  for (const run of text.matchAll(/`+/g)) {
    const size = run[0].length;
    if (previous.has(size)) closes.set(previous.get(size)!, run.index + size);
    previous.set(size, run.index);
  }
  let [output, opened, start] = ["", "", 0];
  for (let token = pattern.exec(text); token; token = pattern.exec(text)) {
    pattern.lastIndex = closes.get(token.index) ?? pattern.lastIndex;
    if (token[1] || (token[2] && (pattern === MARKER || !closes.has(token.index)))) continue;
    opened = token[3] ?? "";
    const width = cpLen(text.slice(token.index, pattern.lastIndex));
    output += text.slice(start, token.index) + (token[2] ? "\0" : " ").repeat(width);
    start = pattern.lastIndex;
  }
  return [output + text.slice(start), opened];
}

type FenceState = [marker: string, code: boolean, paragraph: boolean];
type Block = [offset: number, text: string, outgoing: boolean];
/** Match outer lists and quotes before opening new ones. @param row (string): line. @param stack (string[]): list padding or empty for quotes. @param next (string): next line. @param open (string): marker. @param prose (boolean): prose open. @param end (string): open comment. @return (tuple): marker, skip flag and prose state. */
function scanLine(row: string, next: string, stack: string[], open: string, prose: boolean, end: string): FenceState {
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
function blocks(rows: string[], first: number, exported: boolean): Block[] {
  let [fence, comment, section] = ["", "", ""];
  const [parents, body, block]: [string[], Block[], [number, string][]] = [[], [], []];
  let [offset, paragraph] = [rows.slice(0, first).reduce((n, r) => n + cpLen(r) + 1, 0), false];
  for (let [i, row] of [...rows.slice(first), ""].entries()) {
    const here = offset;
    offset += cpLen(row) + 1;
    const next = (rows[first + i + 1] ?? "").replace(TRAIL, "");
    let code = false;
    if (!comment || !paragraph || /^[ >\t]*$/.test(row.replace(TRAIL, "")))
      [fence, code, paragraph] = scanLine(row.replace(/\r$/, ""), next, parents, fence, paragraph, comment);
    if (code) continue;
    if (!fence) [row, comment] = visible(row, comment, section);
    const heading = HEADING.test(row);
    const continuation = parents.length && /^(?: {2}|\t|$)/.test(next);
    const split = BREAK.test(row) || LIST.test(row.replace(LEAD, "")) || (!pyStrip(row) && !continuation);
    if (block.length && (fence || heading || i + first === rows.length || split)) {
      body.push([block[0]![0], block.map(([, text]) => text).join("\n"), section === "## Links"]);
      block.length = 0;
    }
    if (heading) {
      section = exported ? row : "";
      body.push([here, row, false]);
    } else if (!fence && (block.length || pyStrip(row))) block.push([here, row]);
  }
  return body;
}

/** Split prose at sentence boundaries. @param body (array): blocks. @return (Generator): quotes. */
function* quotes(body: Block[]): Generator<Block> {
  for (const [offset, block, outgoing] of body) {
    if (!block.includes("[[")) continue;
    const row = (block.includes("`") ? mask(block, INLINE)[0] : block).replace(LEAD, "");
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
