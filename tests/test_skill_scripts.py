import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "skill/scripts/readiness.sh"
SH = shutil.which("sh")

pytestmark = pytest.mark.skipif(os.name == "nt" or SH is None, reason="needs a POSIX sh")


def stub(path: Path, body: str) -> None:
    """Write an executable sh stub.

    @param path (Path): where to write it.
    @param body (str): the script body after the shebang.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"#!{SH}\n{body}\n")
    path.chmod(0o755)


def run(tmp_path: Path, *args: str) -> subprocess.CompletedProcess:
    """Run readiness.sh with only tmp_path/bin on PATH, from tmp_path/work.

    @param tmp_path (Path): the test directory that holds bin/ and work/.
    @param args (str): flags to forward.
    @return (subprocess.CompletedProcess): the finished run.
    """
    work = tmp_path / "work"
    work.mkdir(exist_ok=True)
    env = {"PATH": str(tmp_path / "bin"), "HOME": str(tmp_path)}
    return subprocess.run([SH, str(SCRIPT), *args], cwd=work, env=env, capture_output=True, text=True, timeout=120)


def test_runs_the_selfgraph_command_on_path(tmp_path):
    stub(tmp_path / "bin/selfgraph", 'echo "command $*"')
    stub(tmp_path / "bin/python3", "exit 1")
    result = run(tmp_path, "--store", "kuzu", "--uri", "g.kuzu")
    assert (result.returncode, result.stdout) == (0, "command readiness --store kuzu --uri g.kuzu\n")


@pytest.mark.parametrize("rel", [".venv/bin/selfgraph", ".venv/Scripts/selfgraph", ".venv/Scripts/selfgraph.exe"])
def test_uses_a_project_venv_that_is_not_active(tmp_path, rel):
    stub(tmp_path / "work" / rel, 'echo "venv $*"')
    result = run(tmp_path, "--namespace", "n")
    assert (result.returncode, result.stdout) == (0, "venv readiness --namespace n\n")


def test_falls_back_to_a_python_that_has_selfgraph(tmp_path):
    pytest.importorskip("kuzu")
    stub(tmp_path / "bin/python3", "exit 1")
    stub(tmp_path / "bin/python", f'exec "{sys.executable}" "$@"')
    result = run(tmp_path, "--store", "kuzu", "--uri", str(tmp_path / "g.kuzu"))
    assert result.returncode == 1, result.stderr
    assert json.loads(result.stdout)["reachable"] is True
    assert json.loads(result.stdout)["ready"] is False


def test_falls_back_to_a_local_npm_install_in_a_parent_directory(tmp_path):
    stub(tmp_path / "node_modules/.bin/selfgraph", 'echo "npm $*"')
    stub(tmp_path / "bin/python3", "exit 1")
    result = run(tmp_path, "--namespace", "n")
    assert (result.returncode, result.stdout) == (0, "npm readiness --namespace n\n")


def test_reports_a_missing_command(tmp_path):
    stub(tmp_path / "bin/python3", "exit 1")
    result = run(tmp_path)
    assert result.returncode == 127 and result.stdout == ""
    assert "no selfgraph command found" in result.stderr and "pipx install selfgraph" in result.stderr


def test_skips_a_python_that_only_sees_a_selfgraph_directory(tmp_path):
    (tmp_path / "work/selfgraph").mkdir(parents=True)
    stub(tmp_path / "bin/python3", f'exec "{sys.executable}" -S "$@"')
    result = run(tmp_path)
    assert result.returncode == 127 and "no selfgraph command found" in result.stderr
