const CACHED = 4096;

export type Token =
  | { kind: "literal"; ch: string }
  | { kind: "one"; ranges: ReadonlyArray<readonly [number, number]>; negate: boolean }
  | { kind: "star"; slash: boolean }
  | { kind: "skip"; by: number };

export const NAME_STAR: Token = { kind: "star", slash: false };
export const PATH_STAR: Token = { kind: "star", slash: true };
export const ANY: Token = { kind: "one", ranges: [], negate: true };
export const DIRS: readonly Token[] = [{ kind: "skip", by: 3 }, PATH_STAR, { kind: "literal", ch: "/" }];

/**
 * Build a token that matches one exact character.
 *
 * @param ch (string): the character.
 * @return (Token): the token.
 */
export function literal(ch: string): Token {
  return { kind: "literal", ch };
}

/**
 * Build a token that matches one character other than a slash, inside the ranges or, negated, outside them.
 *
 * @param ranges (Array<[number, number]>): the inclusive code point ranges.
 * @param negate (boolean): whether the class matches characters outside the ranges.
 * @return (Token): the token.
 */
export function charClass(ranges: ReadonlyArray<readonly [number, number]>, negate: boolean): Token {
  return { kind: "one", ranges, negate };
}

interface State {
  positions: number[];
  accept: boolean;
  moves: Map<string, State>;
}

export class Glob {
  private readonly tokens: readonly Token[];
  private readonly states = new Map<string, State>();
  private moves = 0;
  private readonly start: State;

  constructor(tokens: readonly Token[]) {
    this.tokens = tokens;
    this.start = this.state(this.close([0]));
  }

  /**
   * Find or build the matcher state for a set of token positions.
   *
   * @param positions (number[]): the positions, ascending.
   * @return (State): the state.
   */
  private state(positions: number[]): State {
    const key = positions.join(",");
    let found = this.states.get(key);
    if (found === undefined) {
      found = { positions, accept: positions.at(-1) === this.tokens.length, moves: new Map() };
      if (this.states.size < CACHED) this.states.set(key, found);
    }
    return found;
  }

  /**
   * Add every position reachable from a set without reading a character.
   *
   * @param positions (number[]): the positions.
   * @return (number[]): the positions and everything they reach, ascending.
   */
  private close(positions: number[]): number[] {
    const on = new Uint8Array(this.tokens.length + 1);
    for (const i of positions) on[i] = 1;
    this.tokens.forEach((token, i) => {
      if (!on[i]) return;
      if (token.kind === "star") on[i + 1] = 1;
      else if (token.kind === "skip") on[i + 1] = on[i + token.by] = 1;
    });
    const out: number[] = [];
    on.forEach((bit, i) => {
      if (bit) out.push(i);
    });
    return out;
  }

  /**
   * Read one character from a state.
   *
   * @param state (State): the current state.
   * @param ch (string): the character, one code point.
   * @return (State): the next state, with no positions when nothing can match.
   */
  private step(state: State, ch: string): State {
    const out: number[] = [];
    const code = ch.codePointAt(0)!;
    for (const i of state.positions) {
      const token = this.tokens[i];
      if (token === undefined) continue;
      if (token.kind === "literal") {
        if (ch === token.ch) out.push(i + 1);
      } else if (token.kind === "one") {
        if (ch !== "/" && token.ranges.some(([lo, hi]) => lo <= code && code <= hi) !== token.negate) out.push(i + 1);
      } else if (token.kind === "star" && (token.slash || ch !== "/")) {
        out.push(i);
      }
    }
    const found = this.state(this.close(out));
    if (this.moves < CACHED) {
      this.moves++;
      state.moves.set(ch, found);
    }
    return found;
  }

  /**
   * Decide whether the whole text matches, in time linear in its length.
   *
   * @param text (string): the slash-separated path.
   * @return (boolean): true when the glob matches all of it.
   */
  test(text: string): boolean {
    let state = this.start;
    for (const ch of text) {
      state = state.moves.get(ch) ?? this.step(state, ch);
      if (!state.positions.length) return false;
    }
    return state.accept;
  }
}
