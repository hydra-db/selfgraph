from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
ONLY = ["--skip", "tests,text,docstrings,conformance,size,merge"]


def git(repo: Path, *args: str) -> None:
    subprocess.run(
        ["git", "-c", "user.name=t", "-c", "user.email=t@t", *args], cwd=repo, check=True, capture_output=True
    )


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    """A git repo on branch main holding the real errors module, pyproject.toml, and package.json.

    @param tmp_path (Path): the test's temporary folder.
    @return (Path): the repo root, checked out on a feature branch.
    """
    for rel in ("src/selfgraph/errors.py", "pyproject.toml", "typescript/package.json"):
        (tmp_path / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / rel, tmp_path / rel)
    git(tmp_path, "init", "-q", "-b", "main")
    git(tmp_path, "add", ".")
    git(tmp_path, "commit", "-qm", "base")
    git(tmp_path, "checkout", "-qb", "change")
    return tmp_path


def precheck(repo: Path, labels: str = "") -> tuple[int, str]:
    git(repo, "add", ".")
    git(repo, "commit", "-q", "--allow-empty", "-m", "change")
    env = {**os.environ, "PRECHECK_REPO": str(repo), "PR_LABELS": labels}
    done = subprocess.run(
        [sys.executable, str(ROOT / "scripts" / "precheck.py"), "--base", "main", *ONLY],
        env=env,
        capture_output=True,
        text=True,
    )
    return done.returncode, done.stdout


def test_precheck_fails_a_base_error_without_a_code_and_a_code_outside_error_code(repo):
    (repo / "src/selfgraph/new.py").write_text(
        "from .errors import NotFoundError, SelfGraphError, ValidationError\n"
        "\n"
        "\n"
        "def check(x):\n"
        "    if x == 1:\n"
        '        raise SelfGraphError("bare")\n'
        "    if x == 2:\n"
        '        raise ValidationError("typo", code="invalid_argumnt")\n'
        "    if x == 3:\n"
        '        raise ValidationError("default code")\n'
        "    if x == 4:\n"
        '        raise SelfGraphError("coded", code="not_found")\n'
        "    if x == 5:\n"
        '        raise NotFoundError("entity", "e1")\n'
    )
    (repo / "src/selfgraph/aliased.py").write_text(
        'from .errors import SelfGraphError as Failure\n\n\ndef check():\n    raise Failure("aliased")\n'
    )
    (repo / "typescript/src").mkdir(parents=True)
    (repo / "typescript/src/new.ts").write_text(
        'import { SelfGraphError, ValidationError } from "./errors.js";\n'
        "\n"
        "export function check(x: number): void {\n"
        '  if (x === 1) throw new SelfGraphError("bare");\n'
        "  if (x === 2)\n"
        "    throw new SelfGraphError(\n"
        '      "coded",\n'
        '      { code: "not_found" },\n'
        "    );\n"
        '  if (x === 3) throw new ValidationError("default code");\n'
        '  if (x === 4) throw new SelfGraphError("no code given");\n'
        '  if (x === 5) throw new SelfGraphError("closing ) early", { code: "not_found" });\n'
        "}\n"
    )
    code, out = precheck(repo)
    assert code == 1
    assert "[FAIL] error codes" in out
    flagged = [line.strip() for line in out.splitlines() if line.strip().startswith(("src/", "typescript/src/"))]
    assert flagged == [
        "src/selfgraph/aliased.py:5: SelfGraphError without a code; raise the subclass whose code fits, or pass "
        "code= ({ code } in TypeScript)",
        "src/selfgraph/new.py:6: SelfGraphError without a code; raise the subclass whose code fits, or pass code= "
        "({ code } in TypeScript)",
        "src/selfgraph/new.py:8: code 'invalid_argumnt' is not in ErrorCode; use a listed code, or add it to "
        "ErrorCode and HINTS in both SDKs and to docs/errors.md",
        "typescript/src/new.ts:4: SelfGraphError without a code; raise the subclass whose code fits, or pass code= "
        "({ code } in TypeScript)",
        "typescript/src/new.ts:11: SelfGraphError without a code; raise the subclass whose code fits, or pass code= "
        "({ code } in TypeScript)",
    ]


@pytest.mark.skipif(sys.version_info < (3, 11), reason="reading pyproject.toml needs tomllib")
def test_precheck_fails_a_new_core_dependency_unless_labelled_deps_ok(repo):
    pyproject = repo / "pyproject.toml"
    pyproject.write_text(
        pyproject.read_text()
        .replace('"neo4j>=5.14"]', '"neo4j>=5.14", "HTTPX[http2]>=0.27"]', 1)
        .replace('tokenizer = ["tiktoken>=0.5"]', 'tokenizer = ["tiktoken>=0.5", "regex"]', 1)
    )
    package = repo / "typescript/package.json"
    manifest = json.loads(package.read_text())
    manifest["dependencies"]["lodash"] = "^4.17.21"
    manifest["peerDependencies"]["undici"] = "*"
    manifest["optionalDependencies"] = {"left-pad": "^1.3.0"}
    package.write_text(json.dumps(manifest, indent=2) + "\n")
    code, out = precheck(repo)
    assert code == 1
    assert "[FAIL] core dependencies" in out
    assert "pyproject.toml: new core dependency 'httpx' in [project] dependencies" in out
    assert "typescript/package.json: new core dependency 'left-pad' in dependencies or optionalDependencies" in out
    assert "typescript/package.json: new core dependency 'lodash' in dependencies or optionalDependencies" in out
    assert "regex" not in out and "undici" not in out
    code, out = precheck(repo, labels="size-ok,deps-ok")
    assert code == 0
    assert "[warn] core dependencies" in out
    assert "allowed for this PR (deps-ok)" in out
