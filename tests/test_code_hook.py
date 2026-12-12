import os
import stat
import subprocess
import sys
import time

import pytest

from selfgraph.cli import main
from selfgraph.runtime import SETTING_KEYS

HOOKS = ("post-commit", "post-merge", "post-checkout")
BLOCK = (
    "# >>> selfgraph code hook >>>\n"
    "(selfgraph code index .) </dev/null >/dev/null 2>&1 &\n"
    "# <<< selfgraph code hook <<<\n"
)


def git(*argv):
    return subprocess.run(["git", *argv], check=True, capture_output=True, text=True).stdout


@pytest.fixture
def repo(tmp_path, monkeypatch):
    """Run in a new git repository with no global git config and no SELFGRAPH_* variables.

    @param tmp_path (Path): the test's temporary folder.
    @param monkeypatch (pytest.MonkeyPatch): restores the environment afterwards.
    @return (Path): the repository's working tree.
    """
    for key in [k for k in os.environ if k.startswith("GIT_")]:
        monkeypatch.delenv(key)
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    for key in SETTING_KEYS:
        monkeypatch.delenv(f"SELFGRAPH_{key.upper()}", raising=False)
    monkeypatch.setattr("selfgraph.cli.server_command", lambda: ("selfgraph", ["mcp"]))
    root = tmp_path / "repo"
    root.mkdir()
    monkeypatch.chdir(root)
    git("init", "-q")
    return root


def hook(capsys, *argv):
    code = main(["code", "hook", "install", *argv])
    out, err = capsys.readouterr()
    return code, out.splitlines(), err


def test_writes_three_hooks_that_index_in_the_background(capsys, repo):
    code, out, _ = hook(capsys)
    assert code == 0
    assert out == [f"{name}: wrote .git/hooks/{name}" for name in HOOKS]
    for name in HOOKS:
        path = repo / ".git/hooks" / name
        assert path.read_text() == "#!/bin/sh\n" + BLOCK
        assert path.stat().st_mode & stat.S_IXUSR
    assert hook(capsys)[1] == [f"{name}: unchanged .git/hooks/{name}" for name in HOOKS]


def test_passes_flags_roots_and_folder_and_replaces_on_reinstall(capsys, repo):
    (repo / "app/src").mkdir(parents=True)
    os.chdir(repo / "app")
    code, out, _ = hook(capsys, "src", ".", "--store", "kuzu", "--uri", "code db.kuzu", "--namespace", "it's")
    assert code == 0
    assert out[0] == "post-commit: wrote ../.git/hooks/post-commit"
    run = "(cd app && selfgraph --store kuzu --uri 'code db.kuzu' --namespace 'it'\"'\"'s' code index src .)"
    assert (repo / ".git/hooks/post-merge").read_text().splitlines()[2] == f"{run} </dev/null >/dev/null 2>&1 &"
    code, _, err = hook(capsys, "--namespace", "other", "--auth", "u:p")
    assert (code, "--auth holds a credential" in err) == (2, True)
    hook(capsys, "--store", "sqlite", "--namespace", "other", "--auth", "ignored")
    text = (repo / ".git/hooks/post-merge").read_text()
    assert text.count("selfgraph code hook >>>") == 1
    assert "(cd app && selfgraph --store sqlite --namespace other code index .)" in text


def test_keeps_other_hook_lines_and_removes_only_its_own(capsys, repo):
    hooks = repo / ".git/hooks"
    (hooks / "post-commit").write_text("#!/bin/sh\necho mine")
    hook(capsys)
    assert (hooks / "post-commit").read_text() == "#!/bin/sh\necho mine\n" + BLOCK
    code, out, _ = hook(capsys, "--remove")
    assert code == 0
    assert out == [
        "post-commit: wrote .git/hooks/post-commit",
        "post-merge: removed .git/hooks/post-merge",
        "post-checkout: removed .git/hooks/post-checkout",
    ]
    assert (hooks / "post-commit").read_text() == "#!/bin/sh\necho mine\n"
    assert not (hooks / "post-merge").exists()
    assert hook(capsys, "--remove")[1] == ["post-commit: unchanged .git/hooks/post-commit"]


def test_refuses_a_hook_whose_block_lost_its_end_marker(capsys, repo):
    hooks = repo / ".git/hooks"
    text = "#!/bin/sh\n# >>> selfgraph code hook >>>\nold\necho mine\n"
    (hooks / "post-merge").write_text(text)
    message = (
        "error[invalid_argument]: cannot update '.git/hooks/post-merge': line 2 has '# >>> selfgraph code hook >>>' "
        "with no matching '# <<< selfgraph code hook <<<'; add the missing marker or delete line 2, "
        "then run install again"
    )
    for flags in ((), ("--remove",)):
        code, out, err = hook(capsys, *flags)
        assert (code, out, err.splitlines()[0]) == (2, [], message)
        assert (hooks / "post-merge").read_text() == text and not (hooks / "post-commit").exists()


def test_honours_core_hooks_path(capsys, repo):
    git("config", "core.hooksPath", "githooks")
    assert hook(capsys)[1][0] == "post-commit: wrote githooks/post-commit"
    assert (repo / "githooks/post-checkout").read_text() == "#!/bin/sh\n" + BLOCK
    assert not (repo / ".git/hooks/post-checkout").exists()


@pytest.mark.parametrize(
    ("argv", "message", "field"),
    [
        (["--store", "neo4j", "--uri", "bolt://localhost:7687", "--auth", "u:p"], "--auth holds a credential", "auth"),
        (["--store", "neo4j", "--uri", "bolt://u:p@localhost:7687"], "--uri holds a credential", "uri"),
        (["missing"], "'missing' is not a directory", "directories"),
    ],
)
def test_refuses_credentials_and_missing_roots(capsys, repo, argv, message, field):
    code, out, err = hook(capsys, *argv)
    assert (code, out) == (2, [])
    assert message in err and f"field: {field}" in err
    assert not (repo / ".git/hooks/post-commit").exists()


def test_refuses_hooks_the_block_cannot_run_in_and_appends_to_sh_compatible_ones(capsys, repo):
    hooks = repo / ".git/hooks"
    for text, message in [
        ('#!/usr/bin/env python3\nprint("mine")\n', "runs with python3, not sh"),
        ("#!/usr/bin/env -S node --no-warnings\nconsole.log(1)\n", "runs with node, not sh"),
        ('#!/bin/sh\nexec npx lefthook run post-commit "$@"\n', "can stop at exec or exit"),
        ('#!/bin/sh\nif true; then\n  exec pre-commit "$@"\nfi\n', "can stop at exec or exit"),
        ("#!/bin/bash\necho mine\nexit 0\n\n# done\n", "can stop at exec or exit"),
    ]:
        (hooks / "post-merge").write_text(text)
        code, out, err = hook(capsys)
        assert (code, out) == (2, [])
        assert f"error[invalid_argument]: .git/hooks/post-merge {message}" in err
        assert (hooks / "post-merge").read_text() == text
        assert not (hooks / "post-commit").exists()
    text = "#!/usr/bin/env bash\nexec >&2\necho mine\n"
    (hooks / "post-merge").write_text(text)
    assert hook(capsys)[0] == 0
    assert (hooks / "post-merge").read_text() == text + BLOCK


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need extra rights on Windows")
@pytest.mark.parametrize("dangling", [False, True])
def test_never_writes_through_a_symlinked_hook(capsys, repo, dangling):
    script = repo / "scripts/post-commit.sh"
    script.parent.mkdir()
    if not dangling:
        script.write_text("#!/bin/sh\necho team\n")
    (repo / ".git/hooks/post-commit").symlink_to(script)
    code, out, err = hook(capsys)
    assert (code, out) == (2, [])
    assert "error[invalid_argument]: .git/hooks/post-commit is a symlink" in err
    assert (script.read_text() if script.exists() else None) == (None if dangling else "#!/bin/sh\necho team\n")


def test_refuses_outside_a_git_repository(capsys, repo, tmp_path):
    os.chdir(tmp_path)
    code, _, err = hook(capsys)
    assert code == 2
    assert "error[invalid_argument]: the current folder is not in a git working tree" in err


@pytest.mark.skipif(sys.platform == "win32", reason="the fake CLI is a shell script")
def test_commit_runs_the_index_without_waiting_or_failing(capsys, repo, tmp_path, monkeypatch):
    fake, ran = tmp_path / "fake-selfgraph", tmp_path / "ran"
    fake.write_text(f'#!/bin/sh\nprintf "%s\\n" "$PWD" "$@" > "{ran}"\nexit 1\n')
    fake.chmod(0o755)
    monkeypatch.setattr("selfgraph.cli.server_command", lambda: (str(fake), ["mcp"]))
    (repo / "lib").mkdir()
    os.chdir(repo / "lib")
    hook(capsys, "--namespace", "app")
    (repo / "lib/a.py").write_text("x = 1\n")
    git("add", "a.py")
    done = subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"], check=False)
    assert done.returncode == 0
    deadline = time.monotonic() + 20
    while not (ran.exists() and ran.read_text().count("\n") == 6) and time.monotonic() < deadline:
        time.sleep(0.05)
    lines = ran.read_text().splitlines()
    assert os.path.realpath(lines[0]) == os.path.realpath(repo / "lib")
    assert lines[1:] == ["--namespace", "app", "code", "index", "."]
