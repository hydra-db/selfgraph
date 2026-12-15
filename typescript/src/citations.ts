import { ValidationError } from "./errors.js";
import { normalizeText, wordRuns } from "./ids.js";
import { PY_WS_CLASS, pyStrip } from "./internal/py.js";
import { DECIMAL_CLASS, WORD_CLASS } from "./internal/unicode.js";
import type { CitationReport, RetrievalResult, UnsupportedSentence } from "./models.js";
import { CLITIC, DASHES, digitGroups, FILLER, fold, groupSearch, IRREGULAR, STOPWORDS } from "./retrieval.js";
import { stem } from "./terms.js";
import { typeName } from "./validate.js";

const WS = `[${PY_WS_CLASS}]`;
const MARKER = `\\[${WS}*[0-9]+(?:${WS}*,${WS}*[0-9]+)*${WS}*\\]`;
const MARKERS = new RegExp(MARKER, "gu");
const SENTENCE_END = new RegExp(`[.!?]+(?:${WS}*${MARKER})*(?=${WS}+([^${PY_WS_CLASS}])|$)`, "gu");
const ABBREV = new RegExp(
  `(?:^|[^${WORD_CLASS}.])(?:(?:[A-Z]\\.){2,}|(?:e\\.g|i\\.e|Corp|Inc|Co|Ltd|Plc|No|Nos|vs|Dr|Mr|Mrs|Ms|Prof|Fig|Rev|Sec|Art|Dept|Est|Approx|Jr|Sr|Ph\\.D|et${WS}+al)\\.)$`,
  "u",
);
const CONTINUATION = /[\p{Lowercase}\p{Nd}]/u;
const DIGIT = new RegExp(`[${DECIMAL_CLASS}]`, "u");
const ENDING = new RegExp(CLITIC.source, "giu");
const SPLIT = new RegExp(IRREGULAR.source, "giu");
const COMMON = new Set([
  ...STOPWORDS,
  ...FILLER,
  ..."also am been being both but each he her here him his if may might must no nor".split(" "),
  ..."not only she so than then these this those too us very yes yet".split(" "),
]);
const BAD_EVIDENCE = "evidence must be a retrieve result or a list of {n, kind, id, text} records";
const NO_EVIDENCE = "evidence holds no numbered records; check against the result of a numbered retrieve";

/**
 * Read numbered evidence from a retrieve result, its JSON, or its evidence list.
 *
 * @param evidence (unknown): a RetrievalResult, or a list of evidence records.
 * @return (Map<number, [boolean, string]>): whether each record is an entity record, and its text, by its number.
 */
function evidenceTexts(evidence: unknown): Map<number, [boolean, string]> {
  let records = evidence;
  if (records !== null && typeof records === "object" && !Array.isArray(records)) {
    records = (records as { evidence?: unknown }).evidence;
  }
  if (records == null || (Array.isArray(records) && !records.length)) {
    throw new ValidationError(NO_EVIDENCE, { field: "evidence" });
  }
  if (!Array.isArray(records)) throw new ValidationError(BAD_EVIDENCE, { field: "evidence" });
  const texts = new Map<number, [boolean, string]>();
  for (const record of records) {
    const { n, kind, text } = (record !== null && typeof record === "object" ? record : {}) as {
      n?: unknown;
      kind?: unknown;
      text?: unknown;
    };
    if (typeof n !== "number" || !Number.isInteger(n) || typeof text !== "string") {
      throw new ValidationError(BAD_EVIDENCE, { field: "evidence" });
    }
    texts.set(n, [kind === "entity", text]);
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
  for (const raw of answer.split(/\r\n|[\n\r]/)) {
    const line = pyStrip(raw);
    let start = 0;
    for (const end of line.matchAll(SENTENCE_END)) {
      const stop = end.index + end[0].length;
      if (end[0] === "." && CONTINUATION.test(end[1] ?? "") && ABBREV.test(line.slice(start, stop))) continue;
      out.push(pyStrip(line.slice(start, stop)));
      start = stop;
    }
    out.push(pyStrip(line.slice(start)));
  }
  return out;
}

/**
 * The words of a sentence a citation must support: every word that is not a common word, and every number.
 *
 * @param sentence (string): the sentence, markers included.
 * @return (string[]): the distinct terms as written, in order, then each digit group such as a date or a time.
 */
function terms(sentence: string): string[] {
  const found = new Set<string>();
  const text = normalizeText(sentence.replace(MARKERS, " "));
  for (const word of wordRuns(text.replace(SPLIT, " ").replace(ENDING, ""))) {
    if (DIGIT.test(word) || !COMMON.has(fold(word))) found.add(word);
  }
  for (const group of digitGroups(text)) found.add(group);
  return [...found];
}

/**
 * Check an answer's [n] citations against numbered retrieve evidence, without an LLM.
 *
 * @param answer (string): the answer, citing context records as [n] or [n, m].
 * @param evidence (RetrievalResult | unknown): the numbered RetrievalResult, its JSON, or its evidence list.
 * @return (CitationReport): ok (false for an answer with no words), the cited numbers not in the evidence, the sentences with no citation, and the sentences citing a known record with words that none of their cited records hold. When every cited record is an entity record, only the one holding the most of its words (the first on a tie) supports it.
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
    if (cited.every((n) => !texts.has(n))) continue;
    const records = cited.flatMap((n) => {
      const record = texts.get(n);
      return record
        ? [
            {
              entity: record[0],
              words: new Set(wordRuns(fold(record[1]).replace(CLITIC, "")).map(stem)),
              text: fold(record[1]).replace(DASHES, "-"),
            },
          ]
        : [];
    });
    const keyed = terms(sentence).map((term) => ({ term, key: stem(fold(term)) }));
    const has = (r: (typeof records)[number], term: string, key: string) =>
      digitGroups(term)[0] === term ? groupSearch(term).test(r.text) : r.words.has(key);
    const hits = (r: (typeof records)[number]) => keyed.filter(({ term, key }) => has(r, term, key)).length;
    const pool = records.every((r) => r.entity)
      ? [records.reduce((best, r) => (hits(r) > hits(best) ? r : best))]
      : records;
    const missing = keyed.filter(({ term, key }) => !pool.some((r) => has(r, term, key))).map(({ term }) => term);
    if (missing.length) unsupported.push({ sentence, cited, missing });
  }
  return {
    ok: answered && !(unknown.size || uncited.length || unsupported.length),
    unknown: [...unknown].sort((a, b) => a - b),
    uncited,
    unsupported,
  };
}
