import { LLM_HINT } from "../errors.js";
import { log } from "../internal/log.js";
import { MARK_CLASS } from "../internal/marks.js";
import { PY_WS_CLASS, pySplit, pySplitLines } from "../internal/py.js";
import {
  CASELESS_LETTER,
  DECIMAL_CLASS,
  LETTER_CLASS,
  lower,
  UPPERCASE_CLASS,
  WORD_CLASS,
} from "../internal/unicode.js";
import { type InsertWarning, insertWarning, type ParsedDocument, type ParsedExtraction } from "../models.js";
import type { Extractor } from "../protocols.js";
import {
  assembleExtraction,
  FALLBACK_TYPE,
  logPartialFailures,
  type RawEntity,
  type RawRelation,
  WarningSink,
} from "./extractor.js";

const WORD = `[${WORD_CLASS}${MARK_CLASS}&.'\\-]`;
const UPPER = `[${UPPERCASE_CLASS}]`;
const DOT = ".\u2024\ufe52\uff0e";
const ENDS_IN_DOT = `${DOT}\u2025\u2026\u33c2\u33c7\u33d8\ufe19\ufe30`;
const DOT_START = `(?<![${WORD_CLASS}${MARK_CLASS}${ENDS_IN_DOT}])[${DOT}]`;
const NAME = `(?:${DOT_START})?${UPPER}${WORD}*(?:[+#]+(?![${LETTER_CLASS}+#])${WORD}*)?`;
const NUMBER = `[${DECIMAL_CLASS}]${WORD}*`;
const CAP = new RegExp(`(${NAME}(?:[${PY_WS_CLASS}]+${NAME})*)(?:[${PY_WS_CLASS}]+${NUMBER})*`, "gu");
const CASELESS = new RegExp(CASELESS_LETTER, "u");
const NON_ASCII = /\P{ASCII}/u;
const SENT = new RegExp(`(?<=[.!?])[${PY_WS_CLASS}]+`, "u");
const OPENERS = new Set(
  [
    "about across after afterwards again already also although always and anyway apparently as at",
    "basically because before besides but by consequently currently despite during each earlier",
    "eventually every finally for fortunately from furthermore hello hence hi honestly how however if in",
    "initially instead into later luckily maybe meanwhile moreover never nevertheless next nonetheless",
    "now often on once or otherwise overall perhaps please previously recently since so sometimes soon",
    "still then therefore though through throughout thus today tomorrow tonight unfortunately unless",
    "until upon usually via what when whenever where whereas which while why with within without yes",
    "yesterday yet",
  ]
    .join(" ")
    .split(" "),
);
const ALONE = new Set(
  [
    "the a an he she it they we you i this that these those there here his her their our your its monday",
    "tuesday wednesday thursday friday saturday sunday january february march april may june july august",
    "september october november december",
  ]
    .join(" ")
    .split(" "),
);

/**
 * Collapse the whitespace in a matched name and strip the sentence punctuation after it, keeping a leading dot.
 *
 * @param name (string): the matched text.
 * @return (string): the cleaned name.
 */
function clean(name: string): string {
  const joined = pySplit(name).join(" ");
  let end = joined.length;
  while (end > 0 && ".,;:!?".includes(joined[end - 1]!)) end--;
  return joined.slice(0, end);
}

/**
 * Return the cleaned name in a capitalised run without leading sentence openers or a possessive 's that ends it.
 *
 * @param match (RegExpMatchArray): a match of the capitalised-run pattern.
 * @return (string): the name, or "" when the run is only openers, a pronoun, a weekday, or a month.
 */
function nameOf(match: RegExpMatchArray): string {
  const lead = pySplit(match[1]!).map(clean);
  const words = pySplit(match[0]);
  const last = lead.length - 1;
  if (lead[last]!.endsWith("'s")) {
    lead[last] = lead[last]!.slice(0, -2);
    words[last] = lead[last]!;
  }
  const opener = (word: string) => {
    const tail = Array.from(word).slice(1).join("");
    return OPENERS.has(lower(word)) && tail === lower(tail);
  };
  let skip = 0;
  while (skip < lead.length && opener(lead[skip]!)) skip++;
  const rest = lead.slice(skip);
  if (rest.length === 0 || (rest.length === 1 && ALONE.has(lower(rest[0]!)))) return "";
  return clean(words.slice(skip).join(" "));
}

/**
 * List the distinct names in a text that capital letters mark, in text order; none runs over a sentence end.
 *
 * @param text (string): the text.
 * @return (string[]): the names.
 */
export function capitalizedNames(text: string): string[] {
  const lines = text.split(SENT).flatMap((part) => pySplitLines(part));
  const found = lines.flatMap((line) => Array.from(line.matchAll(CAP)));
  return [...new Set(found.map(nameOf).filter((n) => n))];
}

/**
 * Heuristic, LLM-free extraction: capitalised runs, with the numbers after them, become entities and neighbours in a sentence are related.
 *
 * @param text (string): the text to extract from.
 * @return ({ entities: RawEntity[]; relations: RawRelation[] }): the raw entities and relations.
 */
function regexExtract(text: string): { entities: RawEntity[]; relations: RawRelation[] } {
  const entities: RawEntity[] = [];
  const relations: RawRelation[] = [];
  for (const sentence of text.split(SENT)) {
    const names = capitalizedNames(sentence);
    entities.push(...names.map((name) => ({ type: FALLBACK_TYPE, name })));
    for (let i = 0; i + 1 < names.length; i++) {
      relations.push({ from_name: names[i]!, type: "RELATED_TO", to_name: names[i + 1]! });
    }
  }
  return { entities, relations };
}

/**
 * Build the warning that the regex pass skipped text in a script without capital letters.
 *
 * @return (InsertWarning): the caseless_script warning.
 */
function caselessWarning(): InsertWarning {
  const message =
    "the heuristic regex finds names by their capital letters, so it skipped text in a script without them, " +
    `such as Chinese, Japanese, Arabic, or Hindi; for model-based extraction, ${LLM_HINT}`;
  return insertWarning("caseless_script", message);
}

export class NERExtractor extends WarningSink implements Extractor {
  readonly tier = "regex";

  /**
   * An LLM-free extractor that uses the heuristic regex pass.
   *
   * @param logged (Set<string>): warning codes already logged, shared across a graph's inserts so each is logged once.
   */
  constructor(private readonly logged: Set<string> = new Set()) {
    super();
  }

  async extract(document: ParsedDocument): Promise<ParsedExtraction> {
    const { entities, relations } = regexExtract(document.text);
    const message = `extracted without an LLM using heuristic regex; for model-based extraction, ${LLM_HINT}`;
    this.warnings = [insertWarning("basic_extraction", message)];
    if (NON_ASCII.test(document.text) && CASELESS.test(document.text)) this.warnings.push(caselessWarning());
    for (const warning of this.warnings) {
      if (this.logged.has(warning.code)) continue;
      this.logged.add(warning.code);
      log(`${warning.code}: ${warning.message}`);
    }
    const facts = assembleExtraction(entities, relations, [], [], this.warnings);
    logPartialFailures(this.warnings);
    return facts;
  }
}
