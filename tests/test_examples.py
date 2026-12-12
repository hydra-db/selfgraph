import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
KUZU_EXAMPLES = sorted(p for p in (ROOT / "examples").glob("*.py") if "KuzuStore(" in p.read_text(encoding="utf-8"))

QUICKSTART_BLOCKS = [
    b
    for b in re.findall(r"```python\n(.*?)```", (ROOT / "docs" / "quickstart.md").read_text(encoding="utf-8"), re.S)
    if "SQLiteStore(" in b
]


def run_example(path, cwd):
    """Run one example script with this interpreter.

    @param path (Path): the example script.
    @param cwd (Path): the working directory, where a persistent store writes its files.
    @return (subprocess.CompletedProcess): the finished process with its captured output.
    """
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(filter(None, [str(ROOT / "src"), os.environ.get("PYTHONPATH")]))}
    return subprocess.run(
        [sys.executable, str(path)], cwd=cwd, env=env, capture_output=True, text=True, timeout=300, check=False
    )


def test_kuzu_examples_run_twice_in_one_directory(tmp_path):
    pytest.importorskip("kuzu")
    assert "sync_quickstart.py" in [p.name for p in KUZU_EXAMPLES]
    for path in KUZU_EXAMPLES:
        cwd = tmp_path / path.stem
        cwd.mkdir()
        first = run_example(path, cwd)
        assert first.returncode == 0, f"{path.name}: {first.stderr}"
        second = run_example(path, cwd)
        assert second.returncode == 0, f"{path.name}: {second.stderr}"
        assert second.stdout == first.stdout, path.name


def test_quickstart_doc_sqlite_snippets_run_in_order_twice(tmp_path):
    assert len(QUICKSTART_BLOCKS) >= 2
    for i, block in enumerate(QUICKSTART_BLOCKS):
        (tmp_path / f"snippet_{i}.py").write_text(block, encoding="utf-8")
    for _ in range(2):
        for i in range(len(QUICKSTART_BLOCKS)):
            done = run_example(tmp_path / f"snippet_{i}.py", tmp_path)
            assert done.returncode == 0, done.stderr
