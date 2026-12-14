import { ANY, charClass, DIRS, Glob, literal, NAME_STAR, PATH_STAR, type Token } from "../internal/glob.js";

export interface Rule {
  base: string;
  pattern: Glob;
  negate: boolean;
  dirOnly: boolean;
}

/**
 * Translate a bracket expression starting after its "[" into a one-character token.
 *
 * @param body (string[]): the pattern's code points.
 * @param start (number): the index just past "[".
 * @return ([Token, number] | null): the token and the index past "]", or null when the bracket never closes; throws for a range that runs backwards.
 */
function bracket(body: string[], start: number): [Token, number] | null {
  let i = start;
  const negate = i < body.length && (body[i] === "!" || body[i] === "^");
  if (negate) i++;
  const items: Array<string | null> = [];
  for (;;) {
    if (i >= body.length) return null;
    const ch = body[i]!;
    if (ch === "]" && items.length) break;
    if (ch === "\\" && i + 1 < body.length) {
      items.push(body[i + 1]!);
      i += 2;
    } else if (ch === "-" && items.length && i + 1 < body.length && body[i + 1] !== "]") {
      items.push(null);
      i++;
    } else {
      items.push(ch);
      i++;
    }
  }
  const ranges: Array<[number, number]> = [];
  const code = (item: string | null | undefined) => (item ?? "-").codePointAt(0)!;
  for (let j = 0; j < items.length; ) {
    const lo = code(items[j]);
    if (j + 2 < items.length && items[j + 1] === null) {
      const hi = code(items[j + 2]);
      if (hi < lo) throw new RangeError(`bad character range ${String.fromCodePoint(lo)}-${String.fromCodePoint(hi)}`);
      ranges.push([lo, hi]);
      j += 3;
    } else {
      ranges.push([lo, lo]);
      j++;
    }
  }
  return [charClass(ranges, negate), i + 1];
}

/**
 * Translate the body of an ignore pattern into matcher tokens over a slash-separated path.
 *
 * @param pattern (string): the pattern without its negation, leading slash, or trailing slash.
 * @return (Token[]): the tokens, matched against the whole path.
 */
export function translate(pattern: string): Token[] {
  const body = Array.from(pattern);
  const at = (i: number, text: string) => body.slice(i, i + text.length).join("") === text;
  const out: Token[] = [];
  let i = 0;
  while (i < body.length) {
    if (at(i, "**/") && (i === 0 || body[i - 1] === "/")) {
      out.push(...DIRS);
      i += 3;
    } else if (at(i, "**") && i + 2 === body.length && (i === 0 || body[i - 1] === "/")) {
      out.push(PATH_STAR);
      i += 2;
    } else if (body[i] === "*") {
      while (i < body.length && body[i] === "*") i++;
      out.push(NAME_STAR);
    } else if (body[i] === "?") {
      out.push(ANY);
      i++;
    } else if (body[i] === "[") {
      const found = bracket(body, i + 1);
      if (found === null) {
        out.push(literal("["));
        i++;
      } else {
        out.push(found[0]);
        i = found[1];
      }
    } else if (body[i] === "\\" && i + 1 < body.length) {
      out.push(literal(body[i + 1]!));
      i += 2;
    } else {
      out.push(literal(body[i]!));
      i++;
    }
  }
  return out;
}

/**
 * Parse ignore-file text with gitignore syntax into rules, skipping patterns that never compile.
 *
 * @param text (string): the file content, one pattern per line.
 * @param base (string): the directory the file sits in, relative to the root, "" for the root.
 * @return (Rule[]): the rules in file order.
 */
export function parseRules(text: string, base: string): Rule[] {
  const rules: Rule[] = [];
  for (const raw of text.replace(/^\uFEFF/, "").split("\n")) {
    let line = raw.replace(/\r+$/, "");
    while (line.endsWith(" ") && !line.endsWith("\\ ")) line = line.slice(0, -1);
    if (!line || line.startsWith("#")) continue;
    const negate = line.startsWith("!");
    if (negate || line.startsWith("\\!") || line.startsWith("\\#")) line = line.slice(1);
    const dirOnly = line.endsWith("/");
    line = line.replace(/\/+$/, "");
    if (!line) continue;
    const anchored = line.includes("/");
    line = line.replace(/^\/+/, "");
    if (!line) continue;
    let pattern: Glob;
    try {
      pattern = new Glob([...(anchored ? [] : DIRS), ...translate(line)]);
    } catch {
      continue;
    }
    rules.push({ base, pattern, negate, dirOnly });
  }
  return rules;
}

/**
 * Decide whether a path is ignored: the last rule that matches it wins, and a negated rule keeps it.
 *
 * @param rules (Rule[]): the rules in effect, outermost file first.
 * @param path (string): the path relative to the root, with forward slashes.
 * @param isDir (boolean): whether the path is a directory.
 * @return (boolean): true when the path is ignored.
 */
export function ignored(rules: readonly Rule[], path: string, isDir: boolean): boolean {
  let verdict = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    let local = path;
    if (rule.base) {
      if (!path.startsWith(`${rule.base}/`)) continue;
      local = path.slice(rule.base.length + 1);
    }
    if (rule.pattern.test(local)) verdict = !rule.negate;
  }
  return verdict;
}
