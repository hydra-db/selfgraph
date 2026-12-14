from __future__ import annotations

from dataclasses import dataclass

from .._glob import ANY, DIRS, NAME_STAR, PATH_STAR, Glob, Token, char_class, literal

__all__ = ["Rule", "parse_rules", "ignored"]


@dataclass(frozen=True)
class Rule:
    base: str
    pattern: Glob
    negate: bool
    dir_only: bool


def _class(body: str, i: int) -> tuple[Token, int] | None:
    """Translate a bracket expression after its "[" into a one-character token, raising ValueError for a backward range.

    @param body (str): the pattern.
    @param i (int): the index just past "[".
    @return (tuple[Token, int] | None): the token and the index past "]", or None when it never closes.
    """
    negate = i < len(body) and body[i] in "!^"
    if negate:
        i += 1
    items: list[str | None] = []
    while i < len(body):
        ch = body[i]
        if ch == "]" and items:
            break
        if ch == "\\" and i + 1 < len(body):
            items.append(body[i + 1])
            i += 2
        elif ch == "-" and items and i + 1 < len(body) and body[i + 1] != "]":
            items.append(None)
            i += 1
        else:
            items.append(ch)
            i += 1
    else:
        return None
    ranges: list[tuple[str, str]] = []
    j = 0
    while j < len(items):
        lo = items[j] or "-"
        if j + 2 < len(items) and items[j + 1] is None:
            hi = items[j + 2] or "-"
            if hi < lo:
                raise ValueError(f"bad character range {lo}-{hi}")
            ranges.append((lo, hi))
            j += 3
        else:
            ranges.append((lo, lo))
            j += 1
    return char_class(tuple(ranges), negate), i + 1


def _translate(body: str) -> list[Token]:
    """Translate the body of an ignore pattern into matcher tokens over a slash-separated path.

    @param body (str): the pattern without its negation, leading slash, or trailing slash.
    @return (list[Token]): the tokens, matched against the whole path.
    """
    out: list[Token] = []
    i = 0
    while i < len(body):
        if body.startswith("**/", i) and (i == 0 or body[i - 1] == "/"):
            out += DIRS
            i += 3
        elif body.startswith("**", i) and i + 2 == len(body) and (i == 0 or body[i - 1] == "/"):
            out.append(PATH_STAR)
            i += 2
        elif body[i] == "*":
            while i < len(body) and body[i] == "*":
                i += 1
            out.append(NAME_STAR)
        elif body[i] == "?":
            out.append(ANY)
            i += 1
        elif body[i] == "[":
            found = _class(body, i + 1)
            if found is None:
                out.append(literal("["))
                i += 1
            else:
                out.append(found[0])
                i = found[1]
        elif body[i] == "\\" and i + 1 < len(body):
            out.append(literal(body[i + 1]))
            i += 2
        else:
            out.append(literal(body[i]))
            i += 1
    return out


def parse_rules(text: str, base: str) -> list[Rule]:
    """Parse ignore-file text with gitignore syntax into rules, skipping patterns that never compile.

    @param text (str): the file content, one pattern per line.
    @param base (str): the directory the file sits in, relative to the root, "" for the root.
    @return (list[Rule]): the rules in file order.
    """
    rules: list[Rule] = []
    for raw in text.removeprefix("\ufeff").split("\n"):
        line = raw.rstrip("\r")
        while line.endswith(" ") and not line.endswith("\\ "):
            line = line[:-1]
        if not line or line.startswith("#"):
            continue
        negate = line.startswith("!")
        if negate or line.startswith(("\\!", "\\#")):
            line = line[1:]
        dir_only = line.endswith("/")
        line = line.rstrip("/")
        if not line:
            continue
        anchored = "/" in line
        line = line.lstrip("/")
        if not line:
            continue
        try:
            pattern = Glob([*(() if anchored else DIRS), *_translate(line)])
        except ValueError:
            continue
        rules.append(Rule(base=base, pattern=pattern, negate=negate, dir_only=dir_only))
    return rules


def ignored(rules: list[Rule], path: str, is_dir: bool) -> bool:
    """Decide whether a path is ignored: the last rule that matches it wins, and a negated rule keeps it.

    @param rules (list[Rule]): the rules in effect, outermost file first.
    @param path (str): the path relative to the root, with forward slashes.
    @param is_dir (bool): whether the path is a directory.
    @return (bool): True when the path is ignored.
    """
    verdict = False
    for rule in rules:
        if rule.dir_only and not is_dir:
            continue
        if rule.base:
            if not path.startswith(rule.base + "/"):
                continue
            local = path[len(rule.base) + 1 :]
        else:
            local = path
        if rule.pattern.fullmatch(local):
            verdict = not rule.negate
    return verdict
