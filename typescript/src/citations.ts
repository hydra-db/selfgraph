import { ValidationError } from "./errors.js";
import { normalizeText, wordRuns } from "./ids.js";
import { PY_WS_CLASS, pyStrip } from "./internal/py.js";
import { DECIMAL_CLASS, lower } from "./internal/unicode.js";
import type { CitationReport, RetrievalResult, UnsupportedSentence } from "./models.js";
import { FILLER, fold, STOPWORDS } from "./retrieval.js";
import { stem } from "./terms.js";
import { typeName } from "./validate.js";

const WS = `[${PY_WS_CLASS}]`;
const MARKER = `\\[${WS}*[0-9]+(?:${WS}*,${WS}*[0-9]+)*${WS}*\\]`;
const MARKERS = new RegExp(MARKER, "gu");
const SENTENCE_END = new RegExp(`[.!?]+(?:${WS}*${MARKER})*(?=${WS}|$)`, "gu");
const DIGIT = new RegExp(`[${DECIMAL_CLASS}]`, "u");
const COMMON = new Set([
  ...STOPWORDS,
  ...FILLER,
  ..."also both but each he her here his if no not she so then these this those yes".split(" "),
]);
const BAD_EVIDENCE = "evidence must be a retrieve result or a list of {n, kind, id, text} records";

/**
 * Read numbered evidence from a retrieve result, its JSON, or its evidence list.
 *
 * @param evidence (unknown): a RetrievalResult, or a list of evidence records.
 * @return (Map<number, string>): each record's text by its number.
 */
function evidenceTexts(evidence: unknown): Map<number, string> {
  let records = evidence;
  if (records !== null && typeof records === "object" && !Array.isArray(records)) {
    records = (records as { evidence?: unknown }).evidence;
  }
  records ??= [];
  if (!Array.isArray(records)) throw new ValidationError(BAD_EVIDENCE, { field: "evidence" });
  const texts = new Map<number, string>();
  for (const record of records) {
    const { n, text } = (record !== null && typeof record === "object" ? record : {}) as {
      n?: unknown;
      text?: unknown;
    };
    if (typeof n !== "number" || !Number.isInteger(n) || typeof text !== "string") {
      throw new ValidationError(BAD_EVIDENCE, { field: "evidence" });
    }
    texts.set(n, text);
  }
  return texts;
}

/**
 * Split an answer into sentences: at line breaks, and after ., !, or ? and any markers that follow it.
 *
 * @param answer (string): the answer text.
 * @return (string[]): each sentence, stripped, in order; empty ones included.
 */
function sentences(answer: string): string[] {
  const out: string[] = [];
  for (const line of answer.split(/\r\n|[\n\r]/)) {
    let start = 0;
    for (const end of line.matchAll(SENTENCE_END)) {
      const stop = end.index + end[0].length;
      out.push(pyStrip(line.slice(start, stop)));
      start = stop;
    }
    out.push(pyStrip(line.slice(start)));
  }
  return out;
}

/**
 * The words of a sentence a citation must support: numbers, and capitalized words that are not common words.
 *
 * @param sentence (string): the sentence, markers included.
 * @return (string[]): the distinct terms as written, in order.
 */
function terms(sentence: string): string[] {
  const found = new Set<string>();
  for (const word of wordRuns(normalizeText(sentence.replace(MARKERS, " ")))) {
    const head = Array.from(word)[0]!;
    if (DIGIT.test(word) || (head !== lower(head) && !COMMON.has(fold(word)))) found.add(word);
  }
  return [...found];
}

/**
 * Check an answer's [n] citations against numbered retrieve evidence, without an LLM.
 *
 * @param answer (string): the answer, citing context records as [n] or [n, m].
 * @param evidence (RetrievalResult | unknown): the numbered RetrievalResult, its JSON, or its evidence list.
 * @return (CitationReport): ok (false for an answer with no words), the cited numbers not in the evidence, the sentences with no citation, and the cited sentences with numbers or names that none of their cited records hold.
 */
export function checkCitations(answer: string, evidence: RetrievalResult | unknown): CitationReport {
  if (typeof answer !== "string") {
    throw new ValidationError(`answer must be a string, got ${typeName(answer)}`, { field: "answer" });
  }
  const texts = evidenceTexts(evidence);
  const unknown = new Set<number>();
  const uncited: string[] = [];
  const unsupported: UnsupportedSentence[] = [];
  let answered = false;
  for (const sentence of sentences(answer)) {
    const numbers = [...sentence.matchAll(MARKERS)].flatMap((m) => m[0].match(/[0-9]+/g)!.map(Number));
    const cited = [...new Set(numbers)].sort((a, b) => a - b);
    for (const n of cited) if (!texts.has(n)) unknown.add(n);
    if (!wordRuns(sentence.replace(MARKERS, " ")).length) continue;
    answered = true;
    if (!cited.length) {
      uncited.push(sentence);
      continue;
    }
    const held = new Set(cited.flatMap((n) => (texts.has(n) ? wordRuns(fold(texts.get(n)!)).map(stem) : [])));
    const missing = terms(sentence).filter((term) => !held.has(stem(fold(term))));
    if (missing.length) unsupported.push({ sentence, cited, missing });
  }
  return {
    ok: answered && !(unknown.size || uncited.length || unsupported.length),
    unknown: [...unknown].sort((a, b) => a - b),
    uncited,
    unsupported,
  };
}
