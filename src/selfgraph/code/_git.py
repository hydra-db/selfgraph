from __future__ import annotations

import os
import re
import subprocess
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime
from functools import partial

from .. import _ops
from .._serde import L_SOURCE_VERSION, decode_source_version
from ..errors import NotFoundError, ValidationError
from ..protocols import GraphPrimitives
from ._remote import _HARDENING, GIT_TIMEOUT, _git_env

__all__ = ["COMMIT_SOURCE", "commit_known_at", "git_bytes", "git_output", "user_config", "work_tree_commit"]

COMMIT_SOURCE = "git-commit:"
_SHA = re.compile(r"[0-9a-f]{4,64}")
_PASSED = r"^(safe\.directory|core\.autocrlf|core\.eol)$"


def _quoted(value: str) -> str:
    """Quote a value for a git config file.

    @param value (str): the value.
    @return (str): the value in double quotes, with backslashes, quotes, and control characters escaped.
    """
    escaped = value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n").replace("\t", "\\t")
    return f'"{escaped}"'


@contextmanager
def user_config() -> Iterator[str]:
    """Copy the user's system and global safe.directory and line ending entries into a private global config file.

    @return (Iterator[str]): the file's path, for GIT_CONFIG_GLOBAL, so repository config still wins; removed on exit.
    """
    lines: list[str] = []
    for scope in ("--system", "--global"):
        try:
            done = subprocess.run(
                ["git", "config", scope, "--get-regexp", _PASSED],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                timeout=GIT_TIMEOUT,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired):
            continue
        for line in done.stdout.decode("utf-8", "replace").splitlines():
            key, space, value = line.partition(" ")
            section, _, name = key.partition(".")
            lines.append(f"[{section}]\n\t{name}" + (f" = {_quoted(value)}\n" if space else "\n"))
    with tempfile.TemporaryDirectory(prefix="selfgraph-git-") as folder:
        path = os.path.join(folder, "config")
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as handle:
            handle.write("".join(lines))
        yield path


def _no_filters(cwd: str | None, env: dict[str, str]) -> dict[str, str]:
    """Build git config entries that turn off every filter driver the repository's own config names.

    @param cwd (str | None): the working directory, or None for the current one.
    @param env (dict[str, str]): the environment the git command runs in.
    @return (dict[str, str]): GIT_CONFIG_COUNT, KEY, and VALUE variables that empty each driver's clean, smudge, and
        process commands and make it optional; the variables take any driver name as is, where -c splits at "=".
    """
    done = subprocess.run(
        ["git", "config", "--name-only", "-z", "--get-regexp", r"^filter\."],
        cwd=cwd,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        env=env,
        timeout=GIT_TIMEOUT,
        check=False,
    )
    keys = done.stdout.decode("utf-8", "surrogateescape").split("\0")
    drivers = sorted({key[len("filter.") :].rpartition(".")[0] for key in keys if key})
    options = (("clean", ""), ("smudge", ""), ("process", ""), ("required", "false"))
    entries = [(f"filter.{driver}.{name}", value) for driver in drivers for name, value in options]
    out = {"GIT_CONFIG_COUNT": str(len(entries))}
    for i, (key, value) in enumerate(entries):
        out[f"GIT_CONFIG_KEY_{i}"] = key
        out[f"GIT_CONFIG_VALUE_{i}"] = value
    return out


def git_bytes(
    args: list[str], field: str, cwd: str | None = None, data: bytes | None = None, config: str | None = None
) -> bytes:
    """Run one read-only git command in a working tree and return the bytes it prints.

    @param args (list[str]): the git arguments.
    @param field (str): the argument or flag at fault when git fails.
    @param cwd (str | None): the working directory, or None for the current one.
    @param data (bytes | None): what git reads on standard input, or None for nothing.
    @param config (str | None): the file user_config wrote, or None to write one now.
    @return (bytes): git's standard output; raises ValidationError naming git's own message when git fails.
    """
    if config is None:
        with user_config() as path:
            return git_bytes(args, field, cwd, data, path)
    env = {**_git_env(), "GIT_CONFIG_GLOBAL": config, "GIT_ALLOW_PROTOCOL": ""}
    try:
        done = subprocess.run(
            ["git", *_HARDENING, "-c", "core.quotePath=false", *args],
            cwd=cwd,
            input=data or b"",
            capture_output=True,
            env={**env, **_no_filters(cwd, env)},
            timeout=GIT_TIMEOUT,
            check=False,
        )
    except FileNotFoundError:
        raise ValidationError("git is not installed or not on PATH", field=field) from None
    except subprocess.TimeoutExpired:
        message = f"git {' '.join(args)} failed: no answer in {GIT_TIMEOUT:g} seconds"
        raise ValidationError(message, field=field) from None
    if done.returncode:
        reason = done.stderr.decode("utf-8", "replace").strip().splitlines()
        detail = f": {reason[0]}" if reason else ""
        raise ValidationError(f"git {' '.join(args)} failed{detail}", field=field)
    return done.stdout


def git_output(args: list[str], field: str, cwd: str | None = None, config: str | None = None) -> str:
    """Run one read-only git command in a working tree and return what it prints.

    @param args (list[str]): the git arguments.
    @param field (str): the argument or flag at fault when git fails.
    @param cwd (str | None): the working directory, or None for the current one.
    @param config (str | None): the file user_config wrote, or None to write one now.
    @return (str): git's standard output; raises ValidationError naming git's own message when git fails.
    """
    return git_bytes(args, field, cwd, None, config).decode("utf-8", "replace")


def work_tree_commit(root: str, config: str) -> tuple[str, frozenset[str], frozenset[str]] | None:
    """Read the HEAD commit of the git work tree a root sits in, the files under it that match it, and those deleted.

    @param root (str): the real root directory.
    @param config (str): the file user_config wrote once per run.
    @return (tuple[str, frozenset[str], frozenset[str]] | None): the commit SHA, the root-relative paths whose content
        is the commit's, and the root-relative paths of the commit missing from the work tree, or None when the root is
        in no git work tree with a commit.
    """
    git = partial(git_output, field="roots", cwd=root, config=config)
    try:
        commit = git(["rev-parse", "--verify", "HEAD^{commit}"]).strip()
        tracked = git(["ls-tree", "-r", "-z", "--name-only", "HEAD"]).split("\0")
        diff = ["diff", "--ignore-submodules=dirty", "--name-only", "-z", "--relative"]
        changed = git([*diff, "HEAD"]).split("\0")
        deleted = git([*diff, "--diff-filter=D", "HEAD"])
    except ValidationError:
        return None
    return commit, frozenset(tracked) - frozenset(changed), frozenset(deleted.split("\0")) - {""}


async def commit_known_at(runner: GraphPrimitives, ns: str, at_commit: object, known_at: object) -> datetime:
    """Map a git commit, or its nearest indexed ancestor, to the end of the last clean index run at it.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param at_commit (object): a full or unique short commit SHA.
    @param known_at (object): the known_at also given, which must be None.
    @return (datetime): the knowledge time to read at; raises ValidationError for a bad or ambiguous SHA, and
        NotFoundError when neither the commit nor an ancestor of it was indexed.
    """
    if not isinstance(at_commit, str) or not _SHA.fullmatch(at_commit.lower()):
        message = f"at_commit must be a commit SHA of 4 to 64 hex digits, got {at_commit!r}"
        raise ValidationError(message, field="at_commit")
    if known_at is not None:
        raise ValidationError("pass at_commit or known_at, not both", field="at_commit")
    sha = at_commit.lower()
    stamped: dict[str, datetime] = {}
    async for rows in _ops.scan_nodes(runner, ns, L_SOURCE_VERSION):
        for version in map(decode_source_version, rows):
            commit = version.metadata.get("commit")
            if version.source_id.startswith(COMMIT_SOURCE) and isinstance(commit, str):
                stamped[commit] = max(stamped.get(commit, version.created_at), version.created_at)
    matches = sorted(commit for commit in stamped if commit.startswith(sha))
    if len(matches) > 1:
        listed = ", ".join(matches[:3])
        message = f"at_commit {sha!r} matches {len(matches)} indexed commits, {listed}; give more digits"
        raise ValidationError(message, field="at_commit")
    if matches:
        return stamped[matches[0]]
    try:
        ancestors = git_output(["rev-list", sha, "--"], "at_commit").split()
    except ValidationError:
        ancestors = []
    found = next((stamped[commit] for commit in ancestors if commit in stamped), None)
    if found is None:
        message = (
            f"no code index run with a clean work tree at commit {sha!r} or an ancestor of it in namespace {ns!r}; "
            "index the repository at that commit with no uncommitted changes, or run from inside the repository so git "
            "rev-list can find an indexed ancestor"
        )
        raise NotFoundError("Commit", sha, message)
    return found
