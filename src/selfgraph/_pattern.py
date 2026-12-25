import re

MAX_PARTS = 100
MAX_TEXT = 10_000
_ESCAPE = r"\\[dw\\^$.*+?()[\]{}|/]"
_MEMBER = r"(?:[^\\[\]^-]|\\[\\^$.*+?()[\]{}|/-])"
_CLASS = rf"\[\^?(?:(?!&&|~~|\|\|)(?:{_MEMBER}(?:-{_MEMBER})?|\\[dw]))+\]"
_ATOM = re.compile(rf"({_ESCAPE}|{_CLASS}|[^\\^$*+?()[\]{{}}|])([*+?]|\{{[0-9]{{1,4}}(?:,[0-9]{{0,4}})?\}})?")


def pattern_atoms(pattern: str) -> list[tuple[re.Pattern[str], int, int | None]] | None:
    """Split a property pattern into one-character matchers, each with how often it repeats.

    @param pattern (str): the pattern.
    @return (list[tuple[re.Pattern[str], int, int | None]] | None): each matcher with its fewest and most repeats, None
        for no limit; or None when the pattern is empty, too long, or uses syntax the two SDKs do not share.
    """
    atoms: list[tuple[re.Pattern[str], int, int | None]] = []
    end = 0
    while end < len(pattern):
        found = _ATOM.match(pattern, end)
        if found is None or len(atoms) == MAX_PARTS:
            return None
        end = found.end()
        atom, repeat = found.group(1), found.group(2) or "{1}"
        low, comma, high = {"*": "0,", "+": "1,", "?": "0,1"}.get(repeat, repeat[1:-1]).partition(",")
        least = int(low)
        most = least if not comma else int(high) if high else None
        if most is not None and most < least:
            return None
        try:
            atoms.append((re.compile(atom, re.ASCII | re.DOTALL), least, most))
        except re.error:
            return None
    return atoms or None


def matches_pattern(pattern: str, text: str) -> bool:
    """Report whether a whole text of at most MAX_TEXT characters matches a valid property pattern, in linear time.

    @param pattern (str): the pattern.
    @param text (str): the text.
    @return (bool): True when it matches from start to end.
    """
    size = len(text)
    if size > MAX_TEXT:
        return False
    reached = [True] + [False] * size
    for atom, least, most in pattern_atoms(pattern) or ():
        steps = [0] * (size + 2)
        run = 0
        for i in range(size, -1, -1):
            run = run + 1 if i < size and atom.match(text[i]) else 0
            if reached[i] and run >= least:
                steps[i + least] += 1
                steps[i + (run if most is None else min(run, most)) + 1] -= 1
        open_steps = 0
        for i in range(size + 1):
            open_steps += steps[i]
            reached[i] = open_steps > 0
    return reached[size]
