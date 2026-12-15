import pytest

from selfgraph.code._ignore import ignored, parse_rules
from selfgraph.code._languages import LANGUAGES, language_for, tables


def verdict(text, path, is_dir=False, base=""):
    """Parse one ignore file and decide a single path against it.

    @param text (str): the ignore file content.
    @param path (str): the path relative to the root.
    @param is_dir (bool): whether the path is a directory.
    @param base (str): the directory the ignore file sits in.
    @return (bool): whether the path is ignored.
    """
    return ignored(parse_rules(text, base), path, is_dir)


@pytest.mark.parametrize(
    ("text", "path", "is_dir", "expected"),
    [
        ("*.log\n!keep.log", "a.log", False, True),
        ("*.log\n!keep.log", "deep/b.log", False, True),
        ("*.log\n!keep.log", "deep/keep.log", False, False),
        ("!keep.log\n*.log", "keep.log", False, True),
        ("/build", "build", True, True),
        ("/build", "src/build", True, False),
        ("src/gen", "src/gen", True, True),
        ("src/gen", "lib/src/gen", True, False),
        ("out/", "out", True, True),
        ("out/", "out", False, False),
        ("out/", "a/out", True, True),
        ("docs/**/*.md", "docs/a.md", False, True),
        ("docs/**/*.md", "docs/x/y/b.md", False, True),
        ("docs/**/*.md", "other/docs/a.md", False, False),
        ("**/tmp", "a/b/tmp", True, True),
        ("vendor/**", "vendor/a/b.js", False, True),
        ("vendor/**", "vendor", True, False),
        ("a/**/b", "a/b", False, True),
        ("a/**/b", "a/x/y/b", False, True),
        ("*.py", "pkg/mod.py", False, True),
        ("*", "a/b", False, True),
        ("?.py", "a.py", False, True),
        ("?.py", "ab.py", False, False),
        ("?.txt", "\U0001f600.txt", False, True),
        ("\ufeffvendor_stuff/\n*.log", "vendor_stuff", True, True),
        ("\ufeffvendor_stuff/\n*.log", "a.log", False, True),
    ],
)
def test_ignore_patterns_follow_gitignore_rules(text, path, is_dir, expected):
    assert verdict(text, path, is_dir) is expected


@pytest.mark.parametrize(
    ("text", "path", "expected"),
    [
        ("file[0-9].txt", "file3.txt", True),
        ("file[0-9].txt", "filex.txt", False),
        ("[!a]b", "cb", True),
        ("[!a]b", "ab", False),
        ("[^a]b", "ab", False),
        ("lib[!_]*", "lib/core.py", False),
        ("lib[!_]*", "libx", True),
        ("a[--0]b", "a/b", False),
        ("[]x]", "]", True),
        ("[a-]", "-", True),
        ("[\\]]", "]", True),
        ("[a&&b]", "&", True),
        ("[ab", "[ab", True),
        ("\\#hash", "#hash", True),
        ("\\!bang", "!bang", True),
        ("a\\*b", "a*b", True),
        ("a\\*b", "axb", False),
        ("trail\\ ", "trail ", True),
        ("trail  ", "trail", True),
        ("a.b", "axb", False),
        ("(x)+", "(x)+", True),
        ("# note\n\n  \nx\r", "x", True),
        ("# note", "# note", False),
    ],
)
def test_character_classes_escapes_and_comments(text, path, expected):
    assert verdict(text, path) is expected


def test_posix_classes_match_as_in_git():
    cases = [
        ("draft-[[:digit:]].md", "draft-1.md", True),
        ("draft-[[:digit:]].md", "draft-x.md", False),
        ("[[:alpha:]].md", "a.md", True),
        ("[[:upper:]]x", "Ax", True),
        ("[[:upper:]]x", "ax", False),
        ("[![:digit:]].md", "a.md", True),
        ("[![:digit:]].md", "1.md", False),
        ("[[:space:]]x", " x", True),
        ("[[:alnum:]_]", "_", True),
        ("[_[:xdigit:]]", "g", False),
        ("[[:punct:]]", "-", True),
        ("[[:digit:]-z]", "-", True),
        ("[[:digit:]-z]", "b", False),
        ("[[:alpha:]]", "é", False),
        ("[[:alpha:]]", "a]", False),
        ("[[:digit:]", "d]", False),
        ("[[:d]]", "d]", True),
        ("[a-[:digit:]]", "5]", False),
        ("[[:print:]]", "/", False),
    ]
    assert [(text, path, verdict(text, path)) for text, path, _ in cases] == cases


def test_patterns_that_never_compile_are_skipped():
    assert parse_rules("[[:nope:]]\n[[::]]x", "") == []
    assert parse_rules("[z-a]\n[a--b]\n/\n!\n", "") == []
    assert verdict("[z-a]\nx", "x") is True


def test_nested_rules_apply_below_their_base_and_the_last_match_wins():
    rules = parse_rules("*.tmp", "") + parse_rules("!keep.tmp\n/top.txt", "pkg")
    assert ignored(rules, "a.tmp", False) is True
    assert ignored(rules, "pkg/keep.tmp", False) is False
    assert ignored(rules, "keep.tmp", False) is True
    assert ignored(rules, "pkg/top.txt", False) is True
    assert ignored(rules, "pkg/sub/top.txt", False) is False
    assert ignored(rules, "top.txt", False) is False
    assert ignored(rules, "pkgx/keep.tmp", False) is True


def test_language_for_matches_the_last_extension_ignoring_case():
    assert language_for("app.PY")["id"] == "python"
    assert language_for("types.d.ts")["id"] == "typescript"
    assert language_for("View.TSX")["id"] == "tsx"
    assert language_for("kernel.cu")["id"] == "cpp"
    assert language_for("archive.tar.gz") is None
    assert language_for(".py") is None
    assert language_for("Makefile") is None


def test_tables_follow_a_shared_entry():
    assert tables("tsx") is LANGUAGES["typescript"]
    assert tables("python") is LANGUAGES["python"]
