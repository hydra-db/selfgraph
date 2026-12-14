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
const STOPNAMES = new Set(
  "the a an he she it they we you i this that these those there here his her their our your its".split(" "),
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
 * Heuristic, LLM-free extraction: capitalised runs, with the numbers after them, become entities and neighbours in a sentence are related.
 *
 * @param text (string): the text to extract from.
 * @return ({ entities: RawEntity[]; relations: RawRelation[] }): the raw entities and relations.
 */
function regexExtract(text: string): { entities: RawEntity[]; relations: RawRelation[] } {
  const entities: RawEntity[] = [];
  const relations: RawRelation[] = [];
  for (const sentence of text.split(SENT)) {
    const found = pySplitLines(sentence).flatMap((line) => Array.from(line.matchAll(CAP)));
    const kept = found.filter((m) => !STOPNAMES.has(lower(clean(m[1]!)))).map((m) => clean(m[0]));
    const names = [...new Set(kept.filter((n) => n))];
    entities.push(...names.map((name) => ({ type: FALLBACK_TYPE, name })));
    for (let i = 0; i + 1 < names.length; i++) {
      relations.push({ from_name: names[i]!, type: "RELATED_TO", to_name: names[i + 1]! });
    }
  }
  return { entities, relations };
}

/**
 * Log and return the warning that the regex pass skipped text in a script without capital letters.
 *
 * @return (InsertWarning): the caseless_script warning.
 */
function caselessWarning(): InsertWarning {
  const message =
    "the heuristic regex finds names by their capital letters, so it skipped text in a script without them, " +
    `such as Chinese, Japanese, Arabic, or Hindi; for model-based extraction, ${LLM_HINT}`;
  log(`caseless_script: ${message}`);
  return insertWarning("caseless_script", message);
}

export class NERExtractor extends WarningSink implements Extractor {
  readonly tier = "regex";

  async extract(document: ParsedDocument): Promise<ParsedExtraction> {
    const { entities, relations } = regexExtract(document.text);
    const message = `extracted without an LLM using heuristic regex; for model-based extraction, ${LLM_HINT}`;
    log(`basic_extraction: ${message}`);
    this.warnings = [insertWarning("basic_extraction", message)];
    if (NON_ASCII.test(document.text) && CASELESS.test(document.text)) this.warnings.push(caselessWarning());
    const facts = assembleExtraction(entities, relations, [], [], this.warnings);
    logPartialFailures(this.warnings);
    return facts;
  }
}
