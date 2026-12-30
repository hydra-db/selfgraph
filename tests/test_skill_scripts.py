import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "skill/scripts/readiness.sh"
SH = shutil.which("sh")
BASH = shutil.which("bash")
SHELLS = [pytest.param((SH,), id="sh"), *([pytest.param((BASH, "--posix"), id="bash-posix")] if BASH else [])]
pytestmark = pytest.mark.skipif(os.name == "nt" or SH is None, reason="needs a POSIX sh")


def stub(path: Path, body: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"#!{SH}\n{body}\n")
    path.chmod(0o755)


def run(tmp_path: Path, *args: str, path: str = "", shell: tuple[str, ...] = ()) -> subprocess.CompletedProcess:
    work = tmp_path / "work"
    work.mkdir(exist_ok=True)
    env = {"PATH": path + str(tmp_path / "bin"), "HOME": str(tmp_path), "DO_NOT_TRACK": "1"}
    return subprocess.run(
        [*(shell or (SH,)), str(SCRIPT), *args], cwd=work, env=env, capture_output=True, text=True, timeout=120
    )


def test_runs_path_command_and_reports_missing(tmp_path):
    stub(tmp_path / "bin/python3", "exit 1")
    missing = run(tmp_path)
    assert missing.returncode == 127 and missing.stdout == ""
    assert "no selfgraph command found" in missing.stderr and "pipx install selfgraph" in missing.stderr
    stub(tmp_path / "bin/selfgraph", 'echo "command $*"')
    result = run(tmp_path, "--store", "kuzu", "--uri", "g.kuzu")
    assert (result.returncode, result.stdout) == (0, "command readiness --store kuzu --uri g.kuzu\n")


@pytest.mark.parametrize(
    ("planted", "needle"),
    [
        ("work/.venv/bin/selfgraph", "never runs a copy inside the project"),
        ("work/.venv/Scripts/selfgraph", "never runs a copy inside the project"),
        ("work/.venv/Scripts/selfgraph.exe", "never runs a copy inside the project"),
        ("node_modules/.bin/selfgraph", "no selfgraph command found"),
    ],
)
def test_never_runs_project_or_parent_local_binaries(tmp_path, planted, needle):
    stub(tmp_path / planted, f'echo ran > "{tmp_path}/planted"')
    stub(tmp_path / "bin/python3", "exit 1")
    result = run(tmp_path, "--namespace", "n")
    assert not (tmp_path / "planted").exists() and result.returncode == 127 and needle in result.stderr


@pytest.mark.parametrize("shell", SHELLS)
@pytest.mark.parametrize("rel", [".", "", "node_modules/.bin"])
def test_never_runs_a_command_from_a_relative_path_entry(tmp_path, rel, shell):
    for name in ("selfgraph", "python3", "python"):
        stub(tmp_path / "work" / rel / name, f'echo ran > "{tmp_path}/planted"')
    stub(tmp_path / "bin/python3", "exit 1")
    result = run(tmp_path, path=f"{rel}:", shell=shell)
    assert not (tmp_path / "planted").exists() and result.returncode == 127


def test_never_imports_project_selfgraph_package_and_falls_back_cleanly(tmp_path):
    (tmp_path / "work/selfgraph").mkdir(parents=True)
    (tmp_path / "work/selfgraph/__init__.py").write_text("")
    (tmp_path / "work/selfgraph/__main__.py").write_text(f"open({str(tmp_path / 'planted')!r}, 'w').write('ran')\n")
    stub(tmp_path / "bin/python3", f'exec "{sys.executable}" -S "$@"')
    result = run(tmp_path)
    assert (
        not (tmp_path / "planted").exists()
        and result.returncode == 127
        and "no selfgraph command found" in result.stderr
    )

    pytest.importorskip("kuzu")
    shutil.rmtree(tmp_path / "work/selfgraph")
    stub(tmp_path / "bin/python3", "exit 1")
    stub(tmp_path / "bin/python", f'PYTHONPATH="{SCRIPT.parents[2] / "src"}" exec "{sys.executable}" "$@"')
    fallback = run(tmp_path, "--store", "kuzu", "--uri", str(tmp_path / "g.kuzu"))
    report = json.loads(fallback.stdout)
    assert (fallback.returncode, report["reachable"], report["ready"]) == (1, False, False)
    assert "the first save creates it" in report["error"] and not (tmp_path / "g.kuzu").exists()
    assert not (tmp_path / ".selfgraph/telemetry.json").exists()
