from __future__ import annotations

import logging
import re

from .._marks import MARK_CLASS, UPPERCASE_CLASS
from .._unicode import CASELESS_LETTER, DECIMAL_CLASS, LETTER_CLASS, WORD_CLASS, LazyPattern, lower, upper
from ..errors import LLM_HINT
from ..models import EntityInput, Extraction, InsertWarning, ParsedDocument
from .extractor import _FALLBACK_TYPE, LLMExtractor, _RelOut, _WarningSink, log_partial_failures

_log = logging.getLogger("selfgraph")

__all__ = ["NERExtractor"]

_SPACY = None
_SPACY_READY = False
_SPACY_HAS_LIB = False
_TYPE_MAP = {
    "PERSON": "Person",
    "ORG": "Organization",
    "GPE": "Place",
    "LOC": "Place",
    "PRODUCT": "Product",
    "EVENT": "Event",
    "WORK_OF_ART": "Work",
    "FAC": "Facility",
    "NORP": "Group",
    "LAW": "Law",
    "LANGUAGE": "Language",
}
_WORD = rf"[{WORD_CLASS}&.'\-{MARK_CLASS}]"
_DOT = ".\u2024\ufe52\uff0e"
_ENDS_IN_DOT = _DOT + "\u2025\u2026\u33c2\u33c7\u33d8\ufe19\ufe30"
_DOT_START = rf"(?<![{WORD_CLASS}{MARK_CLASS}{_ENDS_IN_DOT}])[{_DOT}]"
_NAME = rf"(?:{_DOT_START})?[{UPPERCASE_CLASS}]{_WORD}*(?:[+#]+(?![{LETTER_CLASS}+#]){_WORD}*)?"
_NUMBER = rf"[{DECIMAL_CLASS}]{_WORD}*"
_CAP = LazyPattern(rf"({_NAME}(?:\s+{_NAME})*)(?:\s+{_NUMBER})*")
_CASELESS = LazyPattern(CASELESS_LETTER)
_SENT = re.compile(r"(?<=[.!?])\s+")
_STOPNAMES = frozenset(
    {
        "the",
        "a",
        "an",
        "he",
        "she",
        "it",
        "they",
        "we",
        "you",
        "i",
        "this",
        "that",
        "these",
        "those",
        "there",
        "here",
        "his",
        "her",
        "their",
        "our",
        "your",
        "its",
    }
)


def _nlp():
    global _SPACY, _SPACY_READY, _SPACY_HAS_LIB
    if not _SPACY_READY:
        _SPACY_READY = True
        try:
            import spacy
        except ImportError:  # pragma: no cover
            return _SPACY
        _SPACY_HAS_LIB = True
        try:
            _SPACY = spacy.load("en_core_web_sm")
        except OSError:  # pragma: no cover
            _SPACY = None
    return _SPACY


def _spacy_extract(nlp, text: str):
    doc = nlp(text)
    entities = [EntityInput(type=_TYPE_MAP.get(e.label_, _FALLBACK_TYPE), name=e.text) for e in doc.ents]
    tok_ent = {i: e for e in doc.ents for i in range(e.start, e.end)}

    def ent_for(token):
        for node in token.subtree:
            if node.i in tok_ent:
                return tok_ent[node.i]
        return None

    relations = []
    for tok in doc:
        if tok.pos_ != "VERB":
            continue
        subjects = [c for c in tok.children if c.dep_ in ("nsubj", "nsubjpass")]
        objects = [c for c in tok.children if c.dep_ in ("dobj", "attr", "dative", "oprd")]
        for prep in (c for c in tok.children if c.dep_ == "prep"):
            objects += [c for c in prep.children if c.dep_ == "pobj"]
        for subj in subjects:
            se = ent_for(subj)
            if se is None:
                continue
            for obj in objects:
                oe = ent_for(obj)
                if oe is not None and oe.text != se.text:
                    relations.append(_RelOut(from_name=se.text, type=upper(tok.lemma_), to_name=oe.text))
    return entities, relations


def _clean(name: str) -> str:
    """Collapse the whitespace in a matched name and strip the sentence punctuation after it, keeping a leading dot.

    @param name (str): the matched text.
    @return (str): the cleaned name.
    """
    return " ".join(name.split()).rstrip(".,;:!?")


def _regex_extract(text: str):
    entities, relations = [], []
    for sentence in _SENT.split(text):
        found = [m for line in sentence.splitlines() for m in _CAP.finditer(line)]
        kept = (_clean(m.group(0)) for m in found if lower(_clean(m.group(1))) not in _STOPNAMES)
        names = list(dict.fromkeys(n for n in kept if n))
        entities.extend(EntityInput(type=_FALLBACK_TYPE, name=name) for name in names)
        relations.extend(
            _RelOut(from_name=a, type="RELATED_TO", to_name=b) for a, b in zip(names, names[1:], strict=False)
        )
    return entities, relations


def _caseless_warning() -> InsertWarning:
    """Log and return the warning that the regex pass skipped text in a script without capital letters.

    @return (InsertWarning): the caseless_script warning.
    """
    message = (
        "the heuristic regex finds names by their capital letters, so it skipped text in a script without them, "
        f"such as Chinese, Japanese, Arabic, or Hindi; for model-based extraction, {LLM_HINT}"
    )
    _log.warning("caseless_script: %s", message)
    return InsertWarning(code="caseless_script", message=message)


class NERExtractor(_WarningSink):
    def __init__(self, engine: str = "spacy") -> None:
        """An LLM-free extractor: spaCy NER when asked for and installed, else a regex pass.

        @param engine (str): "spacy" to use spaCy when it and a model are installed, or "regex" to never load it.
        """
        self._warnings: list[InsertWarning] = []
        self._engine = engine
        self.tier = "spacy" if engine == "spacy" and _nlp() is not None else "regex"

    async def extract(self, document: ParsedDocument) -> Extraction:
        nlp = _nlp() if self._engine == "spacy" else None
        code = "basic_extraction"
        self.tier = "regex" if nlp is None else "spacy"
        if nlp is not None:
            entities, relations = _spacy_extract(nlp, document.text)
            code, engine = "ner_extraction", "spaCy NER"
        elif self._engine != "spacy":
            entities, relations = _regex_extract(document.text)
            engine = "heuristic regex"
        else:
            entities, relations = _regex_extract(document.text)
            if _SPACY_HAS_LIB:
                engine = "heuristic regex; run 'python -m spacy download en_core_web_sm' for spaCy NER"
            else:
                engine = "heuristic regex; install the 'ner' extra for spaCy NER"
        message = f"extracted without an LLM using {engine}; for model-based extraction, {LLM_HINT}"
        _log.warning("%s: %s", code, message)
        self._warnings = [InsertWarning(code=code, message=message)]
        if nlp is None and not document.text.isascii() and _CASELESS.search(document.text):
            self._warnings.append(_caseless_warning())
        facts = LLMExtractor._assemble(entities, relations, [], [], self._warnings)
        log_partial_failures(self._warnings)
        return facts
