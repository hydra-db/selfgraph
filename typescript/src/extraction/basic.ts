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
  upper,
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
const WORD_CHAR = new RegExp(`[${WORD_CLASS}]`, "u");
const LOWER_WORD = new RegExp(`[${LETTER_CLASS}]+`, "gu");
const NON_ASCII = /\P{ASCII}/u;
const SENT = new RegExp(`(?<=[.!?])[${PY_WS_CLASS}]+`, "u");
const STOPNAMES = new Set(
  (
    "the a an he she it they we you i this that these those there here his her their our your its my " +
    "in on at by for from with without within into onto upon after before during since until till while when whenever " +
    "where wherever whether although though because unless whereas if as than and but or nor yet so between among " +
    "through throughout across around about against along behind beside beyond over under above below near toward " +
    "towards via despite except what which who whom whose why how " +
    "however also then next later finally meanwhile overall therefore thus hence indeed instead moreover furthermore " +
    "additionally besides otherwise nevertheless nonetheless accordingly consequently similarly likewise specifically " +
    "notably importantly fortunately unfortunately surprisingly interestingly basically essentially generally " +
    "typically usually normally recently currently presently previously formerly initially originally eventually " +
    "ultimately immediately already perhaps maybe actually really clearly obviously apparently evidently presumably " +
    "thankfully hopefully honestly frankly anyway anyhow today yesterday tomorrow tonight nowadays now soon always " +
    "never sometimes often rarely seldom"
  ).split(" "),
);
const STANDALONE = new Set(
  (
    "monday tuesday wednesday thursday friday saturday sunday " +
    "january february march april may june july august september october november december " +
    "note summary update question answer example first second third last once twice please thanks sorry yes no"
  ).split(" "),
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
 * Strip leading sentence openers from a regex match and drop standalone non-names.
 *
 * @param m (RegExpExecArray): a match of `CAP`.
 * @param isStart (boolean): whether the match starts a sentence.
 * @param lowercaseWords (Set<string>): all-lowercase words appearing in the text.
 * @return (string): the cleaned entity name, or `""` if dropped.
 */
function keepName(m: RegExpExecArray, isStart: boolean, lowercaseWords: Set<string>): string {
  const rawCap = m[1]!;
  const suffix = m[0].slice(rawCap.length);
  const words = pySplit(clean(rawCap));
  while (words.length > 0 && STOPNAMES.has(lower(words[0]!))) {
    words.shift();
  }
  if (words.length === 0) return "";
  const head = lower(words[0]!);
  if (words.length === 1 && STANDALONE.has(head)) return "";
  if (isStart && words.length === 1 && !suffix && lowercaseWords.has(head)) return "";
  return clean(`${words.join(" ")}${suffix}`);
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
  const lowercaseWords = new Set<string>();
  for (const m of text.matchAll(LOWER_WORD)) {
    const w = m[0];
    if (w === lower(w) && w !== upper(w)) lowercaseWords.add(w);
  }
  for (const sentence of text.split(SENT)) {
    const kept: string[] = [];
    let atSentenceStart = true;
    for (const line of pySplitLines(sentence)) {
      for (const m of line.matchAll(CAP)) {
        const isStart = atSentenceStart && !WORD_CHAR.test(line.slice(0, m.index));
        atSentenceStart = false;
        const name = keepName(m, isStart, lowercaseWords);
        if (name) kept.push(name);
      }
      if (WORD_CHAR.test(line)) atSentenceStart = false;
    }
    const names = [...new Set(kept)];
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
