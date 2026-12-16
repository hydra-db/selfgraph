import { ValidationError } from "./errors.js";
import { normalizeText, wordRuns } from "./ids.js";
import { PY_WS_CLASS, pyStrip } from "./internal/py.js";
import { DECIMAL_CLASS, LETTER_CLASS, WORD_CLASS } from "./internal/unicode.js";
import type { CitationReport, RetrievalResult, UnsupportedSentence } from "./models.js";
import {
  CLITIC,
  DASHES,
  digitGroups,
  FILLER,
  figureRuns,
  fold,
  groupSearch,
  holdsNumbers,
  IRREGULAR,
  type NumberMarks,
  numberSpans,
  STOPWORDS,
  numbers as textNumbers,
  unmarked,
} from "./retrieval.js";
import { stem } from "./terms.js";
import { typeName } from "./validate.js";

const WS = `[${PY_WS_CLASS}]`;
const MARKER = `\\[${WS}*[0-9]+(?:${WS}*,${WS}*[0-9]+)*${WS}*\\]`;
const MARKERS = new RegExp(MARKER, "gu");
const SENTENCE_END = new RegExp(
  `(?<![.!?])([.!?]+)["”'’)»]?((?:${WS}*${MARKER})*)(?=${WS}+([^${PY_WS_CLASS}])|$)`,
  "gu",
);
const ABBREV_TAIL = 64;
const ABBREV = new RegExp(
  `(?:^|[^${WORD_CLASS}.])(?:(?:[A-Z]\\.){2,}|(?:e\\.g|i\\.e|Corp|Inc|Co|Ltd|Plc|No|Nos|vs|Dr|Mr|Mrs|Ms|Prof|Fig|Rev|Sec|Art|Dept|Est|Approx|Jr|Sr|Ph\\.D|et${WS}+al)\\.)$`,
  "gu",
);
const CONTINUATION = /[\p{Lowercase}\p{Nd}]/u;
const DIGIT = new RegExp(`[${DECIMAL_CLASS}]`, "u");
const ENDING = new RegExp(CLITIC.source, "giu");
const SPLIT = new RegExp(IRREGULAR.source, "giu");
const ELISION = new RegExp(`(?<![${WORD_CLASS}])(?:l|d|s|qu|j|n|c)['’ʼ](?=[${LETTER_CLASS}])`, "giu");
const COMMON = new Set([
  ...STOPWORDS,
  ...FILLER,
  ..."also am been being both but each he her here him his if may might must no nor".split(" "),
  ..."not only she so than then these this those too us very yes yet".split(" "),
]);
const FOREIGN = new Set(
  [
    "le la les un une des du de au aux et ou en dans sur est sont été être ce cet cette ces qui que",
    "ne pas se sa ses leur leurs il elle ils elles nous vous je y avec sans sous entre aussi mais",
    "donc dont où lui ont el los las una unos unas del al es fue ser su sus lo por para como más pero",
    "este esta estos estas gli di della dei degli delle dello alla agli alle nel nella nei negli ed è",
    "sono che da dal dalla sul sulla tra fra non anche più os um uma umas do dos das na nas em ao aos",
    "é são foi seu sua com não pelo pela der dem ein eine einer eines und oder ist sind wird werden",
    "wurde zu zum zur im vom bei aus von sich nicht auch auf nach wie dass sie",
    "à par pour notre nos votre vos per für mit einen einem durch über unter aber er wir ihr ihre vor bis",
  ]
    .join(" ")
    .split(" ")
    .map(fold),
);
const NAMES = new Set(["al", "dal", "ed", "nas", "y"]);
const LINKING = new Set([
  ..."accordingly additionally because consequently furthermore hence however indeed meanwhile".split(" "),
  ..."moreover nevertheless nonetheless therefore thus".split(" "),
  ..."across among during into onto through throughout toward towards under upon via within".split(" "),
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
    if (texts.has(n)) {
      throw new ValidationError(
        `evidence has more than one record numbered ${n}; give each record its own number, as a numbered retrieve does`,
        { field: "evidence" },
      );
    }
    texts.set(n, [kind === "entity", text]);
  }
  return texts;
}

/**
 * Split an answer into sentences: at line breaks, and after ., !, or ? and any closing punctuation or markers.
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
      const [matched, punctuation, markers, following] = end;
      const stop = end.index + matched.length;
      if (punctuation === "." && !markers && CONTINUATION.test(following ?? "")) {
        const periodEnd = end.index + punctuation.length;
        ABBREV.lastIndex = Math.max(start, periodEnd - ABBREV_TAIL);
        if (ABBREV.test(line.slice(0, periodEnd))) continue;
      }
      out.push(pyStrip(line.slice(start, stop)));
      start = stop;
    }
    out.push(pyStrip(line.slice(start)));
  }
  return out;
}

/**
 * Tell whether a word carries no content a record must hold.
 *
 * A French, Spanish, Italian, Portuguese, or German function word, or an English discourse marker or plain
 * preposition, counts in lowercase, or as a capitalized first word that is not also a name, so the acronym UN, the
 * name Ed, and the name Indeed in mid-sentence stay content while un, ed, and indeed do not.
 *
 * @param word (string): the word as written.
 * @param first (boolean): true when the word opens its sentence.
 * @return (boolean): true when the word is common.
 */
function isCommon(word: string, first: boolean): boolean {
  const folded = fold(word);
  if (COMMON.has(folded)) return true;
  if (!FOREIGN.has(folded) && !LINKING.has(folded)) return false;
  const rest = word.slice(1);
  return word === word.toLowerCase() || (first && rest === rest.toLowerCase() && !NAMES.has(folded));
}

/**
 * The words of a sentence a citation must support: every word that is not a common word, and every number. A currency code or percent word that a number carries is checked with the number, not as a word.
 *
 * @param sentence (string): the sentence, markers included.
 * @return ([string[], Array<[string, NumberMarks]>]): the distinct terms as written, in order, then each digit group such as a date or a time; and each number as written with its sign and marks.
 */
function terms(sentence: string): [string[], Array<[string, NumberMarks]>] {
  const found = new Set<string>();
  const text = normalizeText(sentence.replace(MARKERS, " "));
  const runs = figureRuns(unmarked(text).replace(SPLIT, " ").replace(ENDING, "").replace(ELISION, ""));
  for (const [i, word] of runs.entries()) {
    if (DIGIT.test(word) || !isCommon(word, i === 0)) found.add(word);
  }
  for (const group of digitGroups(text)) found.add(group);
  return [[...found], numberSpans(text).map(([start, end, number]) => [text.slice(start, end), number])];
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
              words: new Set(figureRuns(fold(record[1]).replace(ELISION, "").replace(CLITIC, "")).map(stem)),
              text: fold(record[1]).replace(DASHES, "-"),
              numbers: textNumbers(fold(record[1])),
            },
          ]
        : [];
    });
    const [words, marked] = terms(sentence);
    const keyed: Array<{ term: string; key: string | NumberMarks }> = [
      ...words.map((term) => ({ term, key: stem(fold(term)) })),
      ...marked.map(([term, key]) => ({ term, key })),
    ];
    const has = (r: (typeof records)[number], term: string, key: string | NumberMarks) =>
      typeof key !== "string"
        ? holdsNumbers(r.numbers, [key])
        : digitGroups(term)[0] === term
          ? groupSearch(term).test(r.text)
          : r.words.has(key);
    const hits = (r: (typeof records)[number]) => keyed.filter(({ term, key }) => has(r, term, key)).length;
    const pool = records.every((r) => r.entity)
      ? [records.reduce((best, r) => (hits(r) > hits(best) ? r : best))]
      : records;
    const lacking = keyed.filter(({ term, key }) => !pool.some((r) => has(r, term, key)));
    const wordsMissing = lacking.filter(({ key }) => typeof key === "string").map(({ term }) => term);
    const missing = [
      ...new Set(
        lacking.filter(({ key }) => typeof key === "string" || !wordsMissing.includes(key[2])).map(({ term }) => term),
      ),
    ];
    if (missing.length) unsupported.push({ sentence, cited, missing });
  }
  return {
    ok: answered && !(unknown.size || uncited.length || unsupported.length),
    unknown: [...unknown].sort((a, b) => a - b),
    uncited,
    unsupported,
  };
}
