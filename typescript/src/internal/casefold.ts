import COMMON from "@unicode/unicode-15.0.0/Case_Folding/C/symbols.mjs";
import FULL from "@unicode/unicode-15.0.0/Case_Folding/F/symbols.mjs";
import { lower } from "./unicode.js";

const TABLE = new Map<string, string>([...COMMON, ...FULL]);

/**
 * Full Unicode case folding (statuses C and F), pinned to Unicode 15.0 so folded keys stay stable.
 *
 * @param text (string): the text to fold.
 * @return (string): the casefolded text.
 */
export function casefold(text: string): string {
  let out = "";
  for (const ch of text) out += TABLE.get(ch) ?? ch;
  return out;
}

const UNFOLD = new Map<string, string[]>();
for (const [ch, folded] of TABLE) if (lower(ch) === ch) UNFOLD.set(folded, [...(UNFOLD.get(folded) ?? []), ch]);
const UNFOLD_WIDTH = Math.max(...[...UNFOLD.keys()].map((folded) => Array.from(folded).length));

/**
 * Every lowercase spelling whose case folding is text, such as straße and strasse for strasse.
 *
 * @param text (string): casefolded text.
 * @param limit (number): the most spellings to return.
 * @return (Set<string> | null): the spellings, or null when there are more than limit.
 */
export function unfold(text: string, limit: number): Set<string> | null {
  const chars = Array.from(text);
  const ways: Set<string>[] = [new Set([""]), ...chars.map(() => new Set<string>())];
  for (const [i, ch] of chars.entries()) {
    const steps: Array<[number, string]> = lower(ch) === ch && casefold(ch) === ch ? [[1, ch]] : [];
    for (let width = 1; width <= Math.min(UNFOLD_WIDTH, chars.length - i); width++) {
      for (const c of UNFOLD.get(chars.slice(i, i + width).join("")) ?? []) steps.push([width, c]);
    }
    for (const [width, c] of steps) {
      const next = ways[i + width]!;
      for (const way of ways[i]!) next.add(way + c);
      if (next.size > limit) return null;
    }
  }
  return ways[chars.length]!;
}
