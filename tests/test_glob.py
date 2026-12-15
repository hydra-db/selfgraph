import time

from selfgraph.code._ignore import parse_rules
from selfgraph.runtime import sync_glob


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
