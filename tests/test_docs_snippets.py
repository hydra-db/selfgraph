import re
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
DOCS = sorted([ROOT / "README.md", *(ROOT / "docs").rglob("*.md"), *(ROOT / "skill").rglob("*.md")])
NEEDS_SERVER = re.compile(r"Neo4jStore|CypherStore|FalkorDBStore|HydraDBStore|PgHydraDBStore|from_env|\.connect\(")
BLOCK = re.compile(r"^( *)```python\n(.*?)^\1```", re.M | re.S)
FENCE = re.compile(r"^( *)```.*?^\1```", re.M | re.S)


EXPECTED = {
    "README.md#facts-that-change": ["company:globex", "company:acme"],
    "docs/retrieval.md#raw-cypher": ["[{'n': 1}]"],
}


def programs():
    """List the Python blocks in the docs that run on their own without a server.

    @return (dict[str, str]): the block's dedented code by `file#heading`, numbered after the first.
    """
    found = {}
    for path in DOCS:
        text = path.read_text(encoding="utf-8")
        for match in BLOCK.finditer(text):
            indent = len(match.group(1))
            code = "".join(line[indent:] for line in match.group(2).splitlines(keepends=True))
            if ("asyncio.run(" in code or "with SyncSelfGraph(" in code) and not NEEDS_SERVER.search(code):
                headings = re.findall(r"^#+ (.+)$", FENCE.sub("", text[: match.start()]), re.M)
                slug = re.sub(r"[^a-z0-9]+", "-", headings[-1].lower()).strip("-") if headings else "top"
                key = f"{path.relative_to(ROOT).as_posix()}#{slug}"
                n = 1
                while key in found:
                    n += 1
                    key = f"{path.relative_to(ROOT).as_posix()}#{slug}-{n}"
                found[key] = code
    return found


def run_snippet(code, cwd):
    """Run a docs snippet as a script in a fresh interpreter.

    @param code (str): the snippet.
    @param cwd (Path): the working directory for files the snippet writes.
    @return (subprocess.CompletedProcess): the finished process.
    """
    script = cwd / "snippet.py"
    script.write_text(code, encoding="utf-8")
    return subprocess.run([sys.executable, str(script)], cwd=cwd, capture_output=True, text=True, timeout=120)


def test_docs_programs_run_and_print_what_the_docs_say(tmp_path):
    pytest.importorskip("kuzu")
    found = programs()
    assert sorted(set(EXPECTED) - set(found)) == []
    failed = {}
    for key, code in found.items():
        cwd = tmp_path / re.sub(r"[^A-Za-z0-9]+", "-", key)
        cwd.mkdir()
        done = run_snippet(code, cwd)
        if done.returncode != 0:
            failed[key] = done.stderr.strip().splitlines()[-1:]
        elif key in EXPECTED and done.stdout.splitlines() != EXPECTED[key]:
            failed[key] = done.stdout.splitlines()
    assert failed == {}
