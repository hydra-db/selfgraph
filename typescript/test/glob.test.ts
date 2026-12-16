import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseRules, translate } from "../src/code/ignore.js";
import { DIRS, Glob } from "../src/internal/glob.js";
import { globPattern } from "../src/runtime.js";

const CASES: Array<[string, string[]]> = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/glob_cases.json", import.meta.url), "utf8"),
);
const SPECIAL = new Set("\\^$.|?*+()[]{}/");
const CLASS_SPECIAL = new Set("\\^[]-");
const esc = (ch: string, special = SPECIAL) => (special.has(ch) ? `\\${ch}` : ch);

/**
 * Compile a sync glob the way it was compiled before the linear matcher, as the reference.
 *
 * @param pattern (string): the glob.
 * @return (RegExp): the regex.
 */
function oldSync(pattern: string): RegExp {
  const tokens = new Map([
    ["**/", "(?:.*/)?"],
    ["**", ".*"],
    ["*", "[^/]*"],
    ["?", "[^/]"],
  ]);
  const parts = pattern.split(/(\*\*\/|\*\*|\*|\?)/);
  const body = parts.map((part) => tokens.get(part) ?? part.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")).join("");
  return new RegExp(`^(?:${body})$`, "su");
}

/**
 * Translate a bracket expression the old way.
 *
 * @param body (string[]): the pattern's code points.
 * @param start (number): the index past "[".
 * @return ([string, number] | null): the class and the index past "]", or null.
 */
function oldBracket(body: string[], start: number): [string, number] | null {
  let i = start;
  const negate = i < body.length && (body[i] === "!" || body[i] === "^");
  let out = negate ? "[^" : "[";
  if (negate) i++;
  for (let first = true; i < body.length; first = false) {
    const ch = body[i]!;
    if (ch === "]" && !first) return [`(?!/)${out}]`, i + 1];
    if (ch === "\\" && i + 1 < body.length) {
      out += esc(body[i + 1]!, CLASS_SPECIAL);
      i += 2;
    } else {
      out += ch === "-" && !first && i + 1 < body.length && body[i + 1] !== "]" ? "-" : esc(ch, CLASS_SPECIAL);
      i++;
    }
  }
  return null;
}

/**
 * Compile an ignore pattern body the way it was compiled before the linear matcher, as the reference.
 *
 * @param pattern (string): the pattern body.
 * @param anchored (boolean): whether the pattern held a slash.
 * @return (RegExp | null): the regex, or null when it never compiles.
 */
function oldIgnore(pattern: string, anchored: boolean): RegExp | null {
  const body = Array.from(pattern);
  const at = (i: number, text: string) => body.slice(i, i + text.length).join("") === text;
  let out = "";
  let i = 0;
  while (i < body.length) {
    const found = body[i] === "[" ? oldBracket(body, i + 1) : null;
    if (at(i, "**/") && (i === 0 || body[i - 1] === "/")) {
      out += "(?:.*/)?";
      i += 3;
    } else if (at(i, "**") && i + 2 === body.length && (i === 0 || body[i - 1] === "/")) {
      out += ".*";
      i += 2;
    } else if (body[i] === "*") {
      while (i < body.length && body[i] === "*") i++;
      out += "[^/]*";
    } else if (body[i] === "?") {
      out += "[^/]";
      i++;
    } else if (found) {
      out += found[0];
      i = found[1];
    } else {
      const step = body[i] === "\\" && i + 1 < body.length ? 2 : 1;
      out += esc(body[i + step - 1]!);
      i += step;
    }
  }
  try {
    return new RegExp(`${anchored ? "^" : "^(?:.*/)?"}${out}$`, "su");
  } catch {
    return null;
  }
}

/**
 * Check the sync glob and both ignore forms of a pattern against the old regexes on every path.
 *
 * @param pattern (string): the pattern.
 * @param paths (string[]): the paths to match.
 * @return (void): nothing.
 */
function expectLikeOld(pattern: string, paths: string[]): void {
  const [old, glob] = [oldSync(pattern.replaceAll("\\", "/").replace(/^(\.\/)+/, "")), globPattern(pattern)];
  expect(
    paths.map((p) => glob.test(p)),
    pattern,
  ).toEqual(paths.map((p) => old.test(p)));
  for (const anchored of [false, true]) {
    const oldRule = oldIgnore(pattern, anchored);
    let rule: Glob | null = null;
    try {
      rule = new Glob([...(anchored ? [] : DIRS), ...translate(pattern)]);
    } catch {}
    expect(rule === null, pattern).toBe(oldRule === null);
    if (rule && oldRule)
      expect(
        paths.map((p) => rule.test(p)),
        pattern,
      ).toEqual(paths.map((p) => oldRule.test(p)));
  }
}

describe("linear glob matcher", () => {
  it.each(CASES)("matches %j like the old regex", expectLikeOld);

  it("matches random patterns like the old regex", () => {
    let seed = 846;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const pick = (items: string[]) => items[Math.floor(random() * items.length)]!;
    const draw = (items: string[], min: number, max: number) =>
      Array.from({ length: min + Math.floor(random() * (max - min + 1)) }, () => pick(items)).join("");
    const patternChars = ["a", "b", "/", "*", "**", "**/", "?", "[", "]", "!", "^", "-", "\\", ".", "z"];
    const pathChars = ["a", "b", "/", "-", "]", "[", ".", "z", "!", "^", "\\", "\n"];
    for (let n = 0; n < 3000; n++) {
      const paths = Array.from({ length: 12 }, () => draw(pathChars, 0, 8));
      expectLikeOld(draw(patternChars, 1, 7), paths);
    }
  });

  it("finishes pathological globs quickly", () => {
    const start = performance.now();
    expect(globPattern(`${"*a".repeat(10)}.md`).test(`${"a".repeat(39)}c`)).toBe(false);
    expect(globPattern(`${"**a".repeat(30)}.md`).test(`${"a".repeat(4000)}c`)).toBe(false);
    expect(globPattern(`${"**/a".repeat(30)}/x`).test(`${"a/".repeat(2000)}c`)).toBe(false);
    expect(globPattern(`${"*a".repeat(50)}.md`).test(`${"a".repeat(4000)}.md`)).toBe(true);
    const lines = [`${"*a".repeat(10)}b`, "*a*a*a*a*a*a*a*a*a*ab", `${"[a]*".repeat(30)}b`, "**/a".repeat(30)];
    const rules = parseRules(lines.join("\n"), "");
    expect(rules).toHaveLength(4);
    for (const rule of rules) {
      for (const path of ["a".repeat(40), "a".repeat(4000), `${"a/".repeat(2000)}c`]) {
        expect(rule.pattern.test(path)).toBe(false);
      }
    }
    expect(performance.now() - start).toBeLessThan(2000);
  });
});
