import { ValidationError } from "./errors.js";
import { FORMAT, normalizeText, wordRuns } from "./ids.js";
import { MARK_CLASS } from "./internal/marks.js";
import { PY_WS_CLASS, pyStrip } from "./internal/py.js";
import { DECIMAL_CLASS, LETTER_CLASS, WORD_CLASS } from "./internal/unicode.js";
import type { CitationReport, RetrievalResult, UnsupportedSentence } from "./models.js";
import {
  CLITIC,
  DASHES,
  DIGIT_GROUP,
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
  UNSPACED,
  unmarked,
} from "./retrieval.js";
import { stem } from "./terms.js";
import { typeName } from "./validate.js";

type Term = { term: string; key: string | NumberMarks };

const WS = `[${PY_WS_CLASS}]`;
const MARKER = `\\[${WS}*[0-9]+(?:${WS}*,${WS}*[0-9]+)*${WS}*\\]`;
const MARKERS = new RegExp(MARKER, "gu");
const SENTENCE_END = new RegExp(
  `(?<![.!?])([.!?]+)["”'’)»]?((?:${WS}*${MARKER})*)(?=${WS}+([^${PY_WS_CLASS}])|$)|[。！？]+[”’」』）]*(?:${WS}*${MARKER})*`,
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
 * Split an answer into sentences at line breaks, and after ., !, ?, 。, ！, or ？ and any closing marks or markers.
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
 * The mark that keeps the digits before a superscript, subscript, or fraction apart from it.
 *
 * @param _ (string): the empty RAISED match.
 * @param superscript (string | undefined): the superscript that follows.
 * @param subscript (string | undefined): the subscript that follows.
 * @return (string): ^ before a superscript, ~ before a subscript, and a space before a fraction.
 */
const joint = (_: string, superscript?: string, subscript?: string): string =>
  superscript ? "^" : subscript ? "~" : " ";

/**
 * Fold an evidence text, with a mark before a superscript, subscript, or fraction that follows a digit.
 *
 * @param text (string): the evidence text.
 * @return (string): the folded text, where 10² reads as 10^2 and not as 102, and 1½ as 1 1/2.
 */
function foldEvidence(text: string): string {
  return fold(text.replace(RAISED, joint));
}

const plain = (text: string): string => text.replace(DASHES, "-").replaceAll("\u2044", "/");

/**
 * Fold a sentence like the evidence, and keep where each folded character was written.
 *
 * @param text (string): the sentence.
 * @return ([string, Array<[number, number]>]): the folded text; and for each of its characters the start and end of the text it folds from.
 */
function foldedSpans(text: string): [string, Array<[number, number]>] {
  let folded = "";
  const spans: Array<[number, number]> = [];
  const raised = new Map([...text.matchAll(RAISED)].map((m) => [m.index, joint(m[0], m[1], m[2])]));
  for (const m of text.matchAll(CLUSTER)) {
    const piece = (raised.get(m.index) ?? "") + fold(m[0]);
    folded += piece;
    for (let i = 0; i < piece.length; i++) spans.push([m.index, m.index + m[0].length]);
  }
  return [folded, spans];
}

/**
 * Replace a match with as many spaces, so the text after it keeps its place.
 *
 * @param match (string): the match.
 * @return (string): the spaces.
 */
function blank(match: string): string {
  return " ".repeat(match.length);
}

/**
 * The words of a sentence a citation must support: every word that is not a common word, and every number. A currency code or percent word that a number carries is checked with the number, not as a word. Terms are read from the text folded like the evidence, so a full-width digit, separator, sign, or mark counts as its plain form.
 *
 * @param sentence (string): the sentence, markers included.
 * @return (Term[]): the distinct terms, each as written with its key: a word and its folded stem, then a folded digit group such as a date or a time, then a number with a superscript, subscript, or fraction as one folded term, then a number's sign and marks.
 */
function terms(sentence: string): Term[] {
  const text = normalizeText(sentence.replace(MARKERS, " "));
  const [folded, spans] = foldedSpans(text);
  const written = (start: number, end: number) => text.slice(spans[start]![0], spans[end - 1]![1]);
  const found = new Map<string, Term>();
  const add = (term: string, key: Term["key"]) => found.set(JSON.stringify([term, key]), { term, key });
  let at = 0;
  const bare = unmarked(folded).replace(SPLIT, blank).replace(ENDING, blank).replace(ELISION, blank);
  for (const [i, run] of figureRuns(bare).entries()) {
    const start = bare.indexOf(run[0]!, at);
    for (let j = 0; j < run.length; j++) at = bare.indexOf(run[j]!, at) + 1;
    const word = written(start, at).replace(FORMAT, "");
    if (DIGIT.test(run) || !isCommon(word, i === 0)) add(word, stem(fold(run)));
  }
  for (const m of folded.replace(DASHES, "-").matchAll(DIGIT_GROUP)) {
    add(written(m.index, m.index + m[0].length), m[0]);
  }
  for (const [run] of text.matchAll(RAISED_NUMBER)) add(run, plain(foldEvidence(run)));
  for (const [start, end, number] of numberSpans(folded)) add(written(start, end), number);
  return [...found.values()];
}

/**
 * Match a digit or Latin stretch only where no ASCII letter or digit touches it on either side.
 *
 * @param stretch (string): the folded stretch.
 * @return (RegExp): the bounded pattern.
 */
function wholeWord(stretch: string): RegExp {
  const escaped = stretch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![0-9A-Za-z])${escaped}(?![0-9A-Za-z])`, "u");
}

const SUPERSCRIPT = "\\xb2\\xb3\\xb9\\u2070-\\u207f";
const SUBSCRIPT = "\\u2080-\\u208e";
const FRACTION = "\\xbc-\\xbe\\u2150-\\u215f\\u2189";
const SEPARATOR = ".,\\ufe50\\ufe52\\uff0c\\uff0e";
const RAISED = new RegExp(`(?<=[${DECIMAL_CLASS}])(?=([${SUPERSCRIPT}])|([${SUBSCRIPT}])|[${FRACTION}])`, "gu");
const RAISED_NUMBER = new RegExp(
  `(?<![${DECIMAL_CLASS}${SUPERSCRIPT}${SUBSCRIPT}${FRACTION}])[${DECIMAL_CLASS}]+(?:[${SEPARATOR}][${DECIMAL_CLASS}]+)*` +
    `[${SUPERSCRIPT}${SUBSCRIPT}${FRACTION}]+(?![${DECIMAL_CLASS}${SUPERSCRIPT}${SUBSCRIPT}${FRACTION}])`,
  "gu",
);
const JOINT = /[ ^~]/;
const CLUSTER = new RegExp(`[\\s\\S][${MARK_CLASS}\\uff9e\\uff9f]*`, "gu");
const ATOM = new RegExp(`${UNSPACED.source}[${MARK_CLASS}]*|[^${UNSPACED.source.slice(1, -1)}]+`, "gu");

/**
 * Report whether an unspaced run splits into pieces that each occur in a text, so a dropped phrase still passes.
 *
 * @param run (string): the folded run.
 * @param texts (readonly string[]): the folded cited texts.
 * @return (boolean): true when pieces of two or more characters, cut only between CJK/Thai characters and never before a combining mark, cover the run, with each digit or Latin stretch inside a piece matched as a whole word or digit group in the same text; a run of one character must occur itself.
 */
function pieces(run: string, texts: readonly string[]): boolean {
  if (Array.from(run).length === 1) return texts.some((text) => text.includes(run));
  const atoms = run.match(ATOM) ?? [];
  const size = atoms.length;
  const starts = [0];
  for (const atom of atoms) starts.push(starts[starts.length - 1]! + atom.length);
  const stops = texts.map((text) => {
    const stop = new Array<number>(size + 1).fill(size);
    for (let j = size - 1; j >= 0; j--) {
      const held = UNSPACED.test(Array.from(atoms[j]!)[0]!) || wholeWord(atoms[j]!).test(text);
      stop[j] = held ? stop[j + 1]! : j;
    }
    return stop;
  });
  const cover = new Array<number>(size + 2).fill(0);
  const last = texts.map(() => -1);
  let depth = 0;
  for (let i = 0; i < size; i++) {
    depth += cover[i]!;
    if (i && !depth) continue;
    const lo = Array.from(atoms[i]!).length >= 2 ? i : i + 1;
    for (let t = 0; t < texts.length; t++) {
      let low = Math.max(i - 1, last[t]!);
      let high = stops[t]![i]! - 1;
      while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (texts[t]!.includes(run.slice(starts[i], starts[mid + 1]))) low = mid;
        else high = mid - 1;
      }
      last[t] = low;
      if (low >= lo) {
        cover[lo + 1]!++;
        cover[low + 2]!--;
      }
    }
  }
  return depth + cover[size]! > 0;
}

/**
 * List the terms that cited records do not hold: a digit group or a number with a superscript, subscript, or fraction as written, a word by its stem, an unspaced run by its pieces, a number by its sign and marks.
 *
 * @param keyed (readonly Term[]): each term as written, and its folded stem, its folded digit group, or its number with sign and marks.
 * @param pool (readonly { words: ReadonlySet<string>; text: string; numbers: readonly NumberMarks[] }[]): the cited records in scope.
 * @return (Term[]): the terms not held with their keys, in order.
 */
function missingTerms(
  keyed: readonly Term[],
  pool: readonly { words: ReadonlySet<string>; text: string; numbers: readonly NumberMarks[] }[],
): Term[] {
  const words = new Set(pool.flatMap((r) => [...r.words]));
  const texts = pool.map((r) => r.text);
  return keyed.filter(({ key }) =>
    typeof key !== "string"
      ? !pool.some((r) => holdsNumbers(r.numbers, [key]))
      : JOINT.test(key) || digitGroups(key)[0] === key
        ? !texts.some((text) => groupSearch(key).test(text))
        : !words.has(key) && !(UNSPACED.test(key) && pieces(key, texts)),
  );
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
              words: new Set(figureRuns(foldEvidence(record[1]).replace(ELISION, "").replace(CLITIC, "")).map(stem)),
              text: plain(foldEvidence(record[1])),
              numbers: textNumbers(foldEvidence(record[1])),
            },
          ]
        : [];
    });
    const keyed = terms(sentence);
    const pool = records.every((r) => r.entity)
      ? [records.reduce((best, r) => (missingTerms(keyed, [r]).length < missingTerms(keyed, [best]).length ? r : best))]
      : records;
    const lacking = missingTerms(keyed, pool);
    const wordsMissing = lacking.filter(({ key }) => typeof key === "string").map(({ key }) => key);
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
