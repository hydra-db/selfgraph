import { type ErrorCode, ValidationError } from "./errors.js";
import { pyRepr } from "./internal/py.js";
import { type InsertWarning, insertWarning, type ParsedExtraction } from "./models.js";
import { typeName } from "./validate.js";

/** True for the shared patterns, false for none, or extra regular expressions masked along with them. */
export type Redact = boolean | readonly string[];

const NAME = String.raw`\b[A-Za-z0-9_.-]{0,40}(?:key|secret|token|password|passwd|pwd)(?![A-Za-z0-9_.-])["']?[ \t]*`;
const QUOTED = String.raw`"[^"\r\n]+"|'[^'\r\n]+'`;
const VALUE = String.raw`[^ \t\r\n"'${"`"},;&()]`;
export const PATTERNS: ReadonlyArray<readonly [string, string, string]> = [
  ["", String.raw`<private>[\s\S]*?(?:</private>|(?![\s\S]))`, "[private]"],
  [
    "",
    String.raw`-----BEGIN[A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END[A-Z0-9 ]{0,40}PRIVATE KEY-----|(?![\s\S]))`,
    "[redacted]",
  ],
  [String.raw`\b[a-z][a-z0-9+.-]{0,30}://[^ \t\r\n:/?#@]{0,128}:`, String.raw`[^ \t\r\n/?#\[\]]+(?=@)`, "[redacted]"],
  [String.raw`\bBearer[ \t]+`, "(?=[A-Za-z._~+/=-]*[0-9])[A-Za-z0-9._~+/=-]{16,}", "[redacted]"],
  [String.raw`\bAuthorization:[ \t]*Basic[ \t]+`, "[A-Za-z0-9+/]{8,}={0,2}", "[redacted]"],
  ["", String.raw`\bsk-[A-Za-z0-9_-]{20,}`, "[redacted]"],
  ["", String.raw`\b[rs]k_live_[A-Za-z0-9]{16,}`, "[redacted]"],
  ["", String.raw`\bgh[oprsu]_[A-Za-z0-9]{20,}`, "[redacted]"],
  ["", String.raw`\bgithub_pat_[A-Za-z0-9_]{20,}`, "[redacted]"],
  ["", String.raw`\bglpat-[A-Za-z0-9_-]{20,}`, "[redacted]"],
  ["", String.raw`\bxox[bp]-[A-Za-z0-9-]{10,}`, "[redacted]"],
  ["", String.raw`\bAKIA[A-Z0-9]{16}\b`, "[redacted]"],
  ["", String.raw`\bAIza[A-Za-z0-9_-]{35}`, "[redacted]"],
  [
    `${NAME}=[ \\t]*`,
    `${QUOTED}|(?![=>\\[])(?=${VALUE}*[0-9])(?=${VALUE}*[A-Za-z])${VALUE}{6,}(?![^ \\t\\r\\n"'\`,;&)])`,
    "[redacted]",
  ],
  [`${NAME}:[ \\t]*`, `${QUOTED}|(?=${VALUE}*[0-9])${VALUE}{8,}`, "[redacted]"],
];

export class Redactor {
  private readonly pattern: RegExp;

  /**
   * Compile the shared patterns, then each extra pattern, into one left-to-right scan.
   *
   * @param extra (readonly string[]): extra regular expressions whose matches are masked as secrets.
   */
  constructor(extra: readonly string[] = []) {
    const parts = PATTERNS.map(([before, secret]) => `(${before})(${secret})`);
    this.pattern = new RegExp([...parts, ...extra.map((p) => `(?:${p})`)].join("|"), "gi");
  }

  /**
   * Mask every private block and secret in a text.
   *
   * @param text (string): the text.
   * @return ([string, number, number]): the masked text, the secrets masked, and the private blocks masked.
   */
  mask(text: string): [string, number, number] {
    const counts = [0, 0];
    const masked = text.replace(this.pattern, (...args: unknown[]) => {
      if (!args[0]) return "";
      for (const [index, [, , mask]] of PATTERNS.entries()) {
        if (args[2 * index + 2] !== undefined) {
          counts[index === 0 ? 1 : 0]! += 1;
          return `${args[2 * index + 1]}${mask}`;
        }
      }
      counts[0]! += 1;
      return "[redacted]";
    });
    return [masked, counts[0]!, counts[1]!];
  }

  /**
   * Mask the quote of every evidence record.
   *
   * @param evidence (readonly T[]): the evidence.
   * @return ([T[], number, number]): the evidence with masked quotes, the secrets masked, and the private blocks masked.
   */
  maskEvidence<T extends { quote?: string | null }>(evidence: readonly T[]): [T[], number, number] {
    let secrets = 0;
    let hidden = 0;
    const out = evidence.map((ev) => {
      if (!ev.quote) return ev;
      const [quote, found, held] = this.mask(ev.quote);
      secrets += found;
      hidden += held;
      return { ...ev, quote };
    });
    return [out, secrets, hidden];
  }

  /**
   * Mask every relation evidence quote of a set of facts.
   *
   * @param facts (ParsedExtraction): the facts.
   * @return ([ParsedExtraction, number, number]): the facts with masked quotes, the secrets masked, and the private blocks masked.
   */
  maskQuotes(facts: ParsedExtraction): [ParsedExtraction, number, number] {
    let secrets = 0;
    let hidden = 0;
    const relations = facts.relations.map((rel) => {
      const [evidence, found, held] = this.maskEvidence(rel.evidence);
      secrets += found;
      hidden += held;
      return { ...rel, evidence };
    });
    return [{ ...facts, relations }, secrets, hidden];
  }
}

let shared: Redactor | null = null;

/**
 * Check a redact option and build its redactor: true for the shared patterns, false for none, or extra patterns.
 *
 * @param value (unknown): true, false, or a list of extra regular expressions masked along with the shared ones.
 * @param code (ErrorCode | undefined): the error code for a bad value, or undefined for the ValidationError default.
 * @return (Redactor | null): the redactor, or null when redaction is off.
 */
export function redactor(value: unknown, code?: ErrorCode): Redactor | null {
  if (value === false) return null;
  if (value === true || (Array.isArray(value) && value.length === 0)) {
    shared ??= new Redactor();
    return shared;
  }
  if (!Array.isArray(value) || !value.every((p) => typeof p === "string" && p)) {
    throw new ValidationError(`redact must be true, false, or a list of regular expressions, got ${typeName(value)}`, {
      code,
      field: "redact",
    });
  }
  for (const pattern of value as string[]) {
    try {
      new RegExp(`(?:${pattern})`, "gi");
    } catch (exc) {
      throw new ValidationError(`redact pattern ${pyRepr(pattern)} is not a valid regular expression`, {
        code,
        field: "redact",
        cause: exc,
      });
    }
  }
  return new Redactor(value as string[]);
}

/**
 * Report how many secrets and private blocks an insert masked, without their values.
 *
 * @param secrets (number): the secrets masked.
 * @param hidden (number): the private blocks masked.
 * @return (InsertWarning[]): the redacted warning, or nothing when nothing was masked.
 */
export function redactedWarning(secrets: number, hidden: number): InsertWarning[] {
  if (!secrets && !hidden) return [];
  const message =
    `masked ${secrets} secret${secrets === 1 ? "" : "s"} and ${hidden} private ` +
    `block${hidden === 1 ? "" : "s"} before the text was stored or sent to the LLM`;
  return [insertWarning("redacted", message)];
}
