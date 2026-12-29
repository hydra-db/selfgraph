from __future__ import annotations

import re
from collections.abc import Callable
from types import ModuleType
from typing import Any

from ._marks import char_class
from ._unicode_data import (
    CASE_IGNORABLE_RANGES,
    CASED_RANGES,
    DECIMAL_RANGES,
    FOLD_TABLE,
    IGNORABLE_RANGES,
    LETTER_RANGES,
    LOWER_TABLE,
    NUMBER_RANGES,
    PICTOGRAPHIC_RANGES,
    SYMBOL_RANGES,
    UPPER_TABLE,
)

LETTER_CLASS = char_class(LETTER_RANGES)
ALNUM_CLASS = LETTER_CLASS + char_class(NUMBER_RANGES)
WORD_CLASS = ALNUM_CLASS + "_"
DECIMAL_CLASS = char_class(DECIMAL_RANGES)
SYMBOL_CLASS = char_class(SYMBOL_RANGES)
IGNORABLE_CLASS = char_class(IGNORABLE_RANGES)
PICTOGRAPHIC_CLASS = char_class(PICTOGRAPHIC_RANGES)

_CASED_CLASS = char_class(CASED_RANGES)
_CASE_IGNORABLE_CLASS = char_class(CASE_IGNORABLE_RANGES)
CASELESS_LETTER = f"(?![{_CASED_CLASS}{_CASE_IGNORABLE_CLASS}])[{LETTER_CLASS}]"


class LazyPattern:
    def __init__(self, source: str) -> None:
        """Hold a regular expression source that compiles on first use, so importing a module stays cheap.

        @param source (str): the pattern source.
        """
        self._source = source
        self._compiled: re.Pattern[str] | None = None

    def __getattr__(self, name: str) -> Callable[..., Any]:
        """Compile the pattern on first use and keep the named attribute, so later lookups skip this hook.

        @param name (str): the re.Pattern attribute, such as search or sub.
        @return (Callable[..., Any]): that attribute of the compiled pattern.
        """
        if name.startswith("_"):
            raise AttributeError(name)
        if self._compiled is None:
            self._compiled = re.compile(self._source)
        value = getattr(self._compiled, name)
        setattr(self, name, value)
        return value


def warm(*modules: ModuleType) -> None:
    """Compile every lazy pattern the modules define, so their first use later does no compiling.

    @param modules (ModuleType): the modules whose module-level patterns to compile.
    @return (None): nothing.
    """
    for module in modules:
        for value in list(vars(module).values()):
            if isinstance(value, LazyPattern):
                value.match  # noqa: B018


_CASED = LazyPattern(f"[{_CASED_CLASS}]")
_CASE_IGNORABLE = LazyPattern(f"[{_CASE_IGNORABLE_CLASS}]")


def _decode(table: str) -> dict[int, str]:
    """Expand a mapping table into a translation table from code point to replacement text.

    @param table (str): space-separated hexadecimal tokens, source[-last][/step]:target[.target], where a range maps
        each source to the target moved by the same distance.
    @return (dict[int, str]): the replacement text of each mapped code point.
    """
    mapping: dict[int, str] = {}
    for token in table.split():
        span, _, target = token.partition(":")
        span, _, step = span.partition("/")
        first, _, last = span.partition("-")
        stride = int(step or 1)
        for offset, cp in enumerate(range(int(first, 16), int(last or first, 16) + 1, stride)):
            mapping[cp] = "".join(chr(int(part, 16) + offset * stride) for part in target.split("."))
    return mapping


_LOWER = _decode(LOWER_TABLE)
_UPPER = _decode(UPPER_TABLE)
_FOLD = _decode(FOLD_TABLE)


def _final_sigma(text: str, index: int) -> bool:
    """Report whether the capital sigma at an index ends a word, so it lowercases to the final form.

    @param text (str): the text holding the sigma.
    @param index (int): the position of the sigma.
    @return (bool): True when a cased letter precedes it and none follows it, ignoring case-ignorable characters.
    """
    before = index - 1
    while before >= 0 and _CASE_IGNORABLE.match(text[before]):
        before -= 1
    if before < 0 or not _CASED.match(text[before]):
        return False
    after = index + 1
    while after < len(text) and _CASE_IGNORABLE.match(text[after]):
        after += 1
    return after == len(text) or not _CASED.match(text[after])


def lower(text: str) -> str:
    """Lowercase text with the Unicode 15.0 mappings, whatever Python version runs.

    @param text (str): the text to lowercase.
    @return (str): the lowercased text.
    """
    parts = text.split("Σ")
    pieces = [parts[0].translate(_LOWER)]
    offset = len(parts[0])
    for part in parts[1:]:
        pieces.append("ς" if _final_sigma(text, offset) else "σ")
        pieces.append(part.translate(_LOWER))
        offset += len(part) + 1
    return "".join(pieces)


def upper(text: str) -> str:
    """Uppercase text with the Unicode 15.0 mappings, whatever Python version runs.

    @param text (str): the text to uppercase.
    @return (str): the uppercased text.
    """
    return text.translate(_UPPER)


def casefold(text: str) -> str:
    """Casefold text with the Unicode 15.0 full folding, whatever Python version runs.

    @param text (str): the text to fold.
    @return (str): the casefolded text.
    """
    return text.translate(_FOLD)


def _unfoldings() -> dict[str, list[str]]:
    """Map each case folding to the lowercase characters that fold to it, other than itself.

    @return (dict[str, list[str]]): the folding to its characters.
    """
    found: dict[str, list[str]] = {}
    for cp, folded in _FOLD.items():
        char = chr(cp)
        if lower(char) == char:
            found.setdefault(folded, []).append(char)
    return found


_UNFOLD = _unfoldings()
_UNFOLD_WIDTH = max(map(len, _UNFOLD))


def unfold(text: str, limit: int) -> set[str] | None:
    """Every lowercase spelling whose case folding is text, such as straße and strasse for strasse.

    @param text (str): casefolded text.
    @param limit (int): the most spellings to return.
    @return (set[str] | None): the spellings, or None when there are more than limit.
    """
    ways: list[set[str]] = [{""}] + [set() for _ in text]
    for i, char in enumerate(text):
        steps = [(1, char)] if lower(char) == char and casefold(char) == char else []
        for width in range(1, min(_UNFOLD_WIDTH, len(text) - i) + 1):
            steps += [(width, c) for c in _UNFOLD.get(text[i : i + width], ())]
        for width, c in steps:
            ways[i + width].update(way + c for way in ways[i])
            if len(ways[i + width]) > limit:
                return None
    return ways[-1]
