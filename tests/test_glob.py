import json
import random
import re
import time
import warnings
from pathlib import Path

import pytest

from selfgraph._glob import DIRS, Glob
from selfgraph.code._ignore import _translate, parse_rules
from selfgraph.runtime import sync_glob

CASES = json.loads((Path(__file__).parent / "fixtures" / "glob_cases.json").read_text(encoding="utf-8"))


def old_sync(pattern):
    """Compile a sync glob the way it was compiled before the linear matcher, as the reference.

    @param pattern (str): the glob.
    @return (re.Pattern): the regex.
    """
    parts = re.split(r"(\*\*/|\*\*|\*|\?)", pattern)
    tokens = {"**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]"}
    return re.compile("".join(tokens.get(part, re.escape(part)) for part in parts), re.DOTALL)


def _old_class(body, i):
    """Translate a bracket expression the old way.

    @param body (str): the pattern.
    @param i (int): the index past "[".
    @return (tuple | None): the class and the index past "]", or None.
    """
    out = "["
    if i < len(body) and body[i] in "!^":
        out += "^"
        i += 1
    first = True
    while i < len(body):
        ch = body[i]
        if ch == "]" and not first:
            return "(?!/)" + out + "]", i + 1
        if ch == "\\" and i + 1 < len(body):
            out += re.escape(body[i + 1])
            i += 2
        else:
            out += "-" if ch == "-" and not first and i + 1 < len(body) and body[i + 1] != "]" else re.escape(ch)
            i += 1
        first = False
    return None


def old_ignore(body, anchored):
    """Compile an ignore pattern body the way it was compiled before the linear matcher, as the reference.

    @param body (str): the pattern body.
    @param anchored (bool): whether the pattern held a slash.
    @return (re.Pattern | None): the regex, or None when it never compiles.
    """
    out = ""
    i = 0
    while i < len(body):
        if body.startswith("**/", i) and (i == 0 or body[i - 1] == "/"):
            out += "(?:.*/)?"
            i += 3
        elif body.startswith("**", i) and i + 2 == len(body) and (i == 0 or body[i - 1] == "/"):
            out += ".*"
            i += 2
        elif body[i] == "*":
            while i < len(body) and body[i] == "*":
                i += 1
            out += "[^/]*"
        elif body[i] == "?":
            out += "[^/]"
            i += 1
        elif body[i] == "[" and (found := _old_class(body, i + 1)):
            out += found[0]
            i = found[1]
        else:
            step = 2 if body[i] == "\\" and i + 1 < len(body) else 1
            out += re.escape(body[i + step - 1])
            i += step
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", FutureWarning)
        try:
            return re.compile(("^" if anchored else "^(?:.*/)?") + out + "$", re.DOTALL)
        except re.error:
            return None


def assert_like_old(pattern, paths):
    """Check the sync glob and both ignore forms of a pattern against the old regexes on every path.

    @param pattern (str): the pattern.
    @param paths (list[str]): the paths to match.
    @return (None): nothing.
    """
    old, new = old_sync(pattern), sync_glob(pattern)
    assert [new.fullmatch(p) for p in paths] == [bool(old.fullmatch(p)) for p in paths], pattern
    for anchored in (False, True):
        old = old_ignore(pattern, anchored)
        try:
            new = Glob([*(() if anchored else DIRS), *_translate(pattern)])
        except ValueError:
            new = None
        assert (old is None) == (new is None), pattern
        if new is not None:
            assert [new.fullmatch(p) for p in paths] == [bool(old.fullmatch(p)) for p in paths], pattern


@pytest.mark.parametrize(("pattern", "paths"), CASES)
def test_globs_match_like_the_old_regex(pattern, paths):
    assert_like_old(pattern, paths)


def test_random_patterns_match_like_the_old_regex():
    rng = random.Random(846)
    pattern_chars = ["a", "b", "/", "*", "**", "**/", "?", "[", "]", "!", "^", "-", "\\", ".", "z"]
    path_chars = ["a", "b", "/", "-", "]", "[", ".", "z", "!", "^", "\\", "\n"]
    for _ in range(3000):
        pattern = "".join(rng.choice(pattern_chars) for _ in range(rng.randint(1, 7)))
        assert_like_old(pattern, ["".join(rng.choices(path_chars, k=rng.randint(0, 8))) for _ in range(12)])


def test_pathological_globs_finish_quickly():
    start = time.perf_counter()
    assert not sync_glob("*a" * 10 + ".md").fullmatch("a" * 39 + "c")
    assert not sync_glob("**a" * 30 + ".md").fullmatch("a" * 4000 + "c")
    assert not sync_glob("**/a" * 30 + "/x").fullmatch("a/" * 2000 + "c")
    assert sync_glob("*a" * 50 + ".md").fullmatch("a" * 4000 + ".md")
    rules = parse_rules("\n".join(["*a" * 10 + "b", "*a*a*a*a*a*a*a*a*a*ab", "[a]*" * 30 + "b", "**/a" * 30]), "")
    assert len(rules) == 4
    for rule in rules:
        assert not rule.pattern.fullmatch("a" * 40)
        assert not rule.pattern.fullmatch("a" * 4000)
        assert not rule.pattern.fullmatch("a/" * 2000 + "c")
    assert time.perf_counter() - start < 2
