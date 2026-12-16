from __future__ import annotations

import math
import re
from collections.abc import Iterator, Mapping, Sequence
from typing import TypedDict

from typing_extensions import NotRequired

from ._unicode import DECIMAL_CLASS, LETTER_CLASS, WORD_CLASS, LazyPattern
from .errors import ValidationError
from .ids import _word_runs, normalize_text, type_name
from .models import CitationReport, ContextEvidence, RetrievalResult, UnsupportedSentence
from .retrieval import (
    _CLITIC,
    _DASHES,
    _FILLER,
    _IRREGULAR,
    _STOPWORDS,
    _digit_groups,
    _figure_runs,
    _fold,
    _group_search,
    _holds_numbers,
    _number_spans,
    _numbers,
    _unmarked,
)
from .terms import stem

__all__ = ["CitationEvidence", "check_citations"]

_MARKER = r"\[\s*[0-9]+(?:\s*,\s*[0-9]+)*\s*\]"
_MARKERS = re.compile(_MARKER)
_SENTENCE_END = re.compile(rf"""(?<![.!?])([.!?]+)["”'’)»]?((?:\s*{_MARKER})*)(?=\s+(\S)|$)""")
_ABBREV_TAIL = 64
_ABBREV = LazyPattern(
    rf"(?:^|[^{WORD_CLASS}.])"
    rf"(?:(?:[A-Z]\.){{2,}}|(?:e\.g|i\.e|Corp|Inc|Co|Ltd|Plc|No|Nos|vs|Dr|Mr|Mrs|Ms|Prof|Fig|Rev|Sec|Art|Dept|Est|Approx|Jr|Sr|Ph\.D|et\s+al)\.)$"
)
_DIGIT = LazyPattern(f"[{DECIMAL_CLASS}]")
_ENDING = LazyPattern(f"(?i){_CLITIC._source}")
_SPLIT = LazyPattern(f"(?i){_IRREGULAR._source}")
_ELISION = LazyPattern(rf"(?i)(?<![{WORD_CLASS}])(?:l|d|s|qu|j|n|c)['’ʼ](?=[{LETTER_CLASS}])")
_COMMON = (
    _STOPWORDS
    | _FILLER
    | frozenset({"also", "am", "been", "being", "both", "but", "each", "he", "her", "here", "him", "his", "if", "may"})
    | frozenset({"might", "must", "no", "nor", "not", "only", "she", "so", "than", "then", "these", "this", "those"})
    | frozenset({"too", "us", "very", "yes", "yet"})
)
_FOREIGN = frozenset(
    _fold(word)
    for word in (
        "le",
        "la",
        "les",
        "un",
        "une",
        "des",
        "du",
        "de",
        "au",
        "aux",
        "et",
        "ou",
        "en",
        "dans",
        "sur",
        "est",
        "sont",
        "été",
        "être",
        "ce",
        "cet",
        "cette",
        "ces",
        "qui",
        "que",
        "ne",
        "pas",
        "se",
        "sa",
        "ses",
        "leur",
        "leurs",
        "il",
        "elle",
        "ils",
        "elles",
        "nous",
        "vous",
        "je",
        "y",
        "avec",
        "sans",
        "sous",
        "entre",
        "aussi",
        "mais",
        "donc",
        "dont",
        "où",
        "lui",
        "ont",
        "el",
        "los",
        "las",
        "una",
        "unos",
        "unas",
        "del",
        "al",
        "es",
        "fue",
        "ser",
        "su",
        "sus",
        "lo",
        "por",
        "para",
        "como",
        "más",
        "pero",
        "este",
        "esta",
        "estos",
        "estas",
        "gli",
        "di",
        "della",
        "dei",
        "degli",
        "delle",
        "dello",
        "alla",
        "agli",
        "alle",
        "nel",
        "nella",
        "nei",
        "negli",
        "ed",
        "è",
        "sono",
        "che",
        "da",
        "dal",
        "dalla",
        "sul",
        "sulla",
        "tra",
        "fra",
        "non",
        "anche",
        "più",
        "os",
        "um",
        "uma",
        "umas",
        "do",
        "dos",
        "das",
        "na",
        "nas",
        "em",
        "ao",
        "aos",
        "é",
        "são",
        "foi",
        "seu",
        "sua",
        "com",
        "não",
        "pelo",
        "pela",
        "der",
        "dem",
        "ein",
        "eine",
        "einer",
        "eines",
        "und",
        "oder",
        "ist",
        "sind",
        "wird",
        "werden",
        "wurde",
        "zu",
        "zum",
        "zur",
        "im",
        "vom",
        "bei",
        "aus",
        "von",
        "sich",
        "nicht",
        "auch",
        "auf",
        "nach",
        "wie",
        "dass",
        "sie",
        "à",
        "par",
        "pour",
        "notre",
        "nos",
        "votre",
        "vos",
        "per",
        "für",
        "mit",
        "einen",
        "einem",
        "durch",
        "über",
        "unter",
        "aber",
        "er",
        "wir",
        "ihr",
        "ihre",
        "vor",
        "bis",
    )
)
_NAMES = frozenset({"al", "dal", "ed", "nas", "y"})
_LINKING = (
    frozenset({"accordingly", "additionally", "because", "consequently", "furthermore", "hence", "however"})
    | frozenset({"indeed", "meanwhile", "moreover", "nevertheless", "nonetheless", "therefore", "thus"})
    | frozenset({"across", "among", "during", "into", "onto", "through", "throughout", "toward", "towards"})
    | frozenset({"under", "upon", "via", "within"})
)
_BAD_EVIDENCE = "evidence must be a retrieve result or a list of {n, kind, id, text} records"
_NO_EVIDENCE = "evidence holds no numbered records; check against the result of a numbered retrieve"


class _CitationRecord(TypedDict):
    n: int
    text: str
    kind: NotRequired[str]
    id: NotRequired[str]


CitationEvidence = RetrievalResult | Mapping[str, object] | Sequence[ContextEvidence | _CitationRecord] | None


def _evidence_texts(evidence: object) -> dict[int, tuple[bool, str]]:
    """Read numbered evidence from a retrieve result, its JSON, or its evidence list.

    @param evidence (object): a RetrievalResult, a result as a mapping, or a list of evidence records.
    @return (dict[int, tuple[bool, str]]): whether each record is an entity record, and its text, by its number.
    """
    if isinstance(evidence, RetrievalResult | Mapping):
        evidence = evidence.evidence if isinstance(evidence, RetrievalResult) else evidence.get("evidence")
    if evidence is None or (isinstance(evidence, list | tuple) and not evidence):
        raise ValidationError(_NO_EVIDENCE, field="evidence")
    if not isinstance(evidence, list | tuple):
        raise ValidationError(_BAD_EVIDENCE, field="evidence")
    texts: dict[int, tuple[bool, str]] = {}
    for record in evidence:
        if isinstance(record, ContextEvidence):
            record = record.model_dump()
        n, text = (record.get("n"), record.get("text")) if isinstance(record, Mapping) else (None, None)
        if isinstance(n, float) and math.isfinite(n) and n.is_integer():
            n = int(n)
        if isinstance(n, bool) or not isinstance(n, int) or not isinstance(text, str):
            raise ValidationError(_BAD_EVIDENCE, field="evidence")
        if n in texts:
            raise ValidationError(
                f"evidence has more than one record numbered {n}; give each record its own number, "
                "as a numbered retrieve does",
                field="evidence",
            )
        texts[n] = (record.get("kind") == "entity", text)
    return texts


def _sentences(answer: str) -> Iterator[str]:
    """Split an answer into sentences: at line breaks, and after ., !, or ? and any closing punctuation or markers.

    @param answer (str): the answer text.
    @return (Iterator[str]): each sentence, stripped, in order; empty ones included.
    """
    for line in re.split(r"\r\n|[\n\r]", answer):
        line = line.strip()
        start = 0
        for end in _SENTENCE_END.finditer(line):
            punctuation, markers, following = end.groups(default="")
            if (
                punctuation == "."
                and not markers
                and (following.islower() or following.isdecimal())
                and _ABBREV.search(line, max(start, end.end(1) - _ABBREV_TAIL), end.end(1))
            ):
                continue
            yield line[start : end.end()].strip()
            start = end.end()
        yield line[start:].strip()


def _is_common(word: str, first: bool) -> bool:
    """Tell whether a word carries no content a record must hold.

    A French, Spanish, Italian, Portuguese, or German function word, or an English discourse marker or plain
    preposition, counts in lowercase, or as a capitalized first word that is not also a name, so the acronym UN, the
    name Ed, and the name Indeed in mid-sentence stay content while un, ed, and indeed do not.

    @param word (str): the word as written.
    @param first (bool): True when the word opens its sentence.
    @return (bool): True when the word is common.
    """
    folded = _fold(word)
    if folded in _COMMON:
        return True
    if folded not in _FOREIGN and folded not in _LINKING:
        return False
    return word == word.lower() or (first and word[1:] == word[1:].lower() and folded not in _NAMES)


def _terms(sentence: str) -> tuple[list[str], list[tuple[str, tuple[str, str, str, bool]]]]:
    """The words of a sentence a citation must support: every word that is not a common word, and every number.

    A currency code or percent word that a number carries is checked with the number, not as a word.

    @param sentence (str): the sentence, markers included.
    @return (tuple[list[str], list[tuple[str, tuple[str, str, str, bool]]]]): the distinct terms as written, in
        order, then each digit group such as a date or a time; and each number as written with its sign and marks.
    """
    found: dict[str, None] = {}
    text = normalize_text(_MARKERS.sub(" ", sentence))
    for i, word in enumerate(_figure_runs(_ELISION.sub("", _ENDING.sub("", _SPLIT.sub(" ", _unmarked(text)))))):
        if _DIGIT.search(word) or not _is_common(word, i == 0):
            found.setdefault(word, None)
    for group in _digit_groups(text):
        found.setdefault(group, None)
    return list(found), [(text[start:end], number) for start, end, number in _number_spans(text)]


def check_citations(answer: str, evidence: CitationEvidence) -> CitationReport:
    """Check an answer's [n] citations against numbered retrieve evidence, without an LLM.

    Args:
        answer: the answer, citing context records as [n] or [n, m].
        evidence: the numbered RetrievalResult, its JSON, or its evidence list.

    Returns:
        ok (False for an answer with no words), the cited numbers not in the evidence, the sentences with no
        citation, and the sentences citing a known record with words that none of their cited records hold. When
        every cited record is an entity record, only the one holding the most of its words (the first on a
        tie) supports it.
    """
    if not isinstance(answer, str):
        raise ValidationError(f"answer must be a string, got {type_name(answer)}", field="answer")
    texts = _evidence_texts(evidence)
    unknown: set[int] = set()
    uncited: list[str] = []
    unsupported: list[UnsupportedSentence] = []
    answered = False
    for sentence in _sentences(answer):
        cited = sorted({int(n) for marker in _MARKERS.findall(sentence) for n in re.findall("[0-9]+", marker)})
        unknown.update(n for n in cited if n not in texts)
        if not _word_runs(_MARKERS.sub(" ", sentence)):
            continue
        answered = True
        if not cited:
            uncited.append(sentence)
            continue
        if all(n not in texts for n in cited):
            continue
        records = [
            (
                texts[n][0],
                {stem(word) for word in _figure_runs(_CLITIC.sub("", _ELISION.sub("", _fold(texts[n][1]))))},
                _fold(texts[n][1]).translate(_DASHES),
                _numbers(_fold(texts[n][1])),
            )
            for n in cited
            if n in texts
        ]
        words, numbers = _terms(sentence)
        terms: list[tuple[str, str | tuple[str, str, str, bool]]] = [
            *((term, stem(_fold(term))) for term in words),
            *numbers,
        ]

        def has(record: tuple[bool, set[str], str, list], term: str, key: str | tuple[str, str, str, bool]) -> bool:
            """Tell whether a cited record holds a term.

            @param record (tuple[bool, set[str], str, list]): the record's entity flag, stems, folded text, and numbers.
            @param term (str): the term as written.
            @param key (str | tuple[str, str, str, bool]): the term's stem, or its number with sign and marks.
            @return (bool): True when the record holds it.
            """
            if isinstance(key, tuple):
                return _holds_numbers(record[3], [key])
            return bool(_group_search(term).search(record[2])) if _digit_groups(term) == [term] else key in record[1]

        if all(record[0] for record in records):
            best = max(records, key=lambda r: sum(has(r, term, key) for term, key in terms))
            lacking = [(term, key) for term, key in terms if not has(best, term, key)]
        else:
            lacking = [(term, key) for term, key in terms if not any(has(r, term, key) for r in records)]
        words_missing = [term for term, key in lacking if isinstance(key, str)]
        missing = list(
            dict.fromkeys(term for term, key in lacking if isinstance(key, str) or key[2] not in words_missing)
        )
        if missing:
            unsupported.append(UnsupportedSentence(sentence=sentence, cited=cited, missing=missing))
    return CitationReport(
        ok=answered and not (unknown or uncited or unsupported),
        unknown=sorted(unknown),
        uncited=uncited,
        unsupported=unsupported,
    )
