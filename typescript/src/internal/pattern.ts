const ESCAPE = String.raw`\\[dw\\^$.*+?()[\]{}|/]`;
const MEMBER = String.raw`(?:[^\\[\]^\-]|\\[\\^$.*+?()[\]{}|/\-])`;
const CLASS = String.raw`\[\^?(?:(?!&&|~~|\|\|)(?:${MEMBER}(?:-${MEMBER})?|\\[dw]))+\]`;
const ATOM = new RegExp(
  String.raw`(${ESCAPE}|${CLASS}|[^\\^$*+?()[\]{}|])([*+?]|\{[0-9]{1,4}(?:,[0-9]{0,4})?\})?`,
  "uy",
);
const MAX_PARTS = 100;
const MAX_TEXT = 10_000;
const REPEATS: Readonly<Record<string, string>> = { "*": "0,", "+": "1,", "?": "0,1" };

type Atom = [test: RegExp, least: number, most: number];

/**
 * Split a property pattern into one-character matchers, each with how often it repeats.
 *
 * @param pattern (string): the pattern.
 * @return (Atom[] | null): each matcher with its fewest and most repeats, Infinity for no limit; or null when the pattern is empty, too long, or uses syntax the two SDKs do not share.
 */
export function patternAtoms(pattern: string): Atom[] | null {
  const atoms: Atom[] = [];
  let end = 0;
  while (end < pattern.length) {
    ATOM.lastIndex = end;
    const found = ATOM.exec(pattern);
    if (found === null || atoms.length === MAX_PARTS) return null;
    end = ATOM.lastIndex;
    const repeat = found[2] ?? "{1}";
    const [low, high] = (REPEATS[repeat] ?? repeat.slice(1, -1)).split(",");
    const least = Number(low);
    const most = high === undefined ? least : high === "" ? Number.POSITIVE_INFINITY : Number(high);
    if (most < least) return null;
    try {
      atoms.push([new RegExp(`^${found[1]}$`, "su"), least, most]);
    } catch {
      return null;
    }
  }
  return atoms.length ? atoms : null;
}

/**
 * Report whether a whole text of at most MAX_TEXT characters matches a valid property pattern, in linear time.
 *
 * @param pattern (string): the pattern.
 * @param text (string): the text.
 * @return (boolean): true when it matches from start to end.
 */
export function matchesPattern(pattern: string, text: string): boolean {
  if (text.length > 2 * MAX_TEXT) return false;
  const chars = [...text];
  const size = chars.length;
  if (size > MAX_TEXT) return false;
  const reached = [true, ...new Array<boolean>(size).fill(false)];
  for (const [test, least, most] of patternAtoms(pattern) ?? []) {
    const steps = new Array<number>(size + 2).fill(0);
    let run = 0;
    for (let i = size; i >= 0; i--) {
      run = i < size && test.test(chars[i]!) ? run + 1 : 0;
      if (reached[i] && run >= least) {
        steps[i + least]! += 1;
        steps[i + Math.min(run, most) + 1]! -= 1;
      }
    }
    let open = 0;
    for (let i = 0; i <= size; i++) {
      open += steps[i]!;
      reached[i] = open > 0;
    }
  }
  return reached[size]!;
}
