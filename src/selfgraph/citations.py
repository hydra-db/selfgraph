from __future__ import annotations

import re
from collections.abc import Iterator, Mapping, Sequence
from typing import TypedDict

from typing_extensions import NotRequired

from ._unicode import DECIMAL_CLASS, lower
from .errors import ValidationError
from .ids import _word_runs, normalize_text, type_name
from .models import CitationReport, ContextEvidence, RetrievalResult, UnsupportedSentence
from .retrieval import _FILLER, _STOPWORDS, _fold
from .terms import stem

__all__ = ["CitationEvidence", "check_citations"]

_MARKER = r"\[\s*[0-9]+(?:\s*,\s*[0-9]+)*\s*\]"
_MARKERS = re.compile(_MARKER)
_SENTENCE_END = re.compile(rf"[.!?]+(?:\s*{_MARKER})*(?=\s|$)")
_DIGIT = re.compile(f"[{DECIMAL_CLASS}]")
_COMMON = (
    _STOPWORDS
    | _FILLER
    | frozenset({"also", "both", "but", "each", "he", "her", "here", "his", "if", "no", "not", "she", "so", "then"})
    | frozenset({"these", "this", "those", "yes"})
)
_BAD_EVIDENCE = "evidence must be a retrieve result or a list of {n, kind, id, text} records"


class _CitationRecord(TypedDict):
    n: int
    text: str
    kind: NotRequired[str]
    id: NotRequired[str]


CitationEvidence = RetrievalResult | Mapping[str, object] | Sequence[ContextEvidence | _CitationRecord] | None


def _evidence_texts(evidence: object) -> dict[int, str]:
    """Read numbered evidence from a retrieve result, its JSON, or its evidence list.

    @param evidence (object): a RetrievalResult, a result as a mapping, or a list of evidence records.
    @return (dict[int, str]): each record's text by its number.
    """
    if isinstance(evidence, RetrievalResult | Mapping):
        evidence = evidence.evidence if isinstance(evidence, RetrievalResult) else evidence.get("evidence")
    if evidence is None:
        evidence = []
    if not isinstance(evidence, list | tuple):
        raise ValidationError(_BAD_EVIDENCE, field="evidence")
    texts: dict[int, str] = {}
    for record in evidence:
        if isinstance(record, ContextEvidence):
            record = record.model_dump()
        n, text = (record.get("n"), record.get("text")) if isinstance(record, Mapping) else (None, None)
        if isinstance(n, bool) or not isinstance(n, int) or not isinstance(text, str):
            raise ValidationError(_BAD_EVIDENCE, field="evidence")
        texts[n] = text
    return texts


def _sentences(answer: str) -> Iterator[str]:
    """Split an answer into sentences: at line breaks, and after ., !, or ? and any markers that follow it.

    @param answer (str): the answer text.
    @return (Iterator[str]): each sentence, stripped, in order; empty ones included.
    """
    for line in re.split(r"\r\n|[\n\r]", answer):
        start = 0
        for end in _SENTENCE_END.finditer(line):
            yield line[start : end.end()].strip()
            start = end.end()
        yield line[start:].strip()


def _terms(sentence: str) -> list[str]:
    """The words of a sentence a citation must support: numbers, and capitalized words that are not common words.

    @param sentence (str): the sentence, markers included.
    @return (list[str]): the distinct terms as written, in order.
    """
    found: dict[str, None] = {}
    for word in _word_runs(normalize_text(_MARKERS.sub(" ", sentence))):
        if _DIGIT.search(word) or (word[0] != lower(word[0]) and _fold(word) not in _COMMON):
            found.setdefault(word, None)
    return list(found)


def check_citations(answer: str, evidence: CitationEvidence) -> CitationReport:
    """Check an answer's [n] citations against numbered retrieve evidence, without an LLM.

    Args:
        answer: the answer, citing context records as [n] or [n, m].
        evidence: the numbered RetrievalResult, its JSON, or its evidence list.

    Returns:
        ok (False for an answer with no words), the cited numbers not in the evidence, the sentences with no
        citation, and the cited sentences with numbers or names that none of their cited records hold.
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
        held = {stem(word) for n in cited if n in texts for word in _word_runs(_fold(texts[n]))}
        missing = [term for term in _terms(sentence) if stem(_fold(term)) not in held]
        if missing:
            unsupported.append(UnsupportedSentence(sentence=sentence, cited=cited, missing=missing))
    return CitationReport(
        ok=answered and not (unknown or uncited or unsupported),
        unknown=sorted(unknown),
        uncited=uncited,
        unsupported=unsupported,
    )
