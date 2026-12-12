from __future__ import annotations

import re
import subprocess
from datetime import datetime
from typing import Any

from .. import _ops
from .._serde import L_SOURCE_VERSION, decode_source_version
from ..errors import NotFoundError, ValidationError
from ._remote import GIT_TIMEOUT, _git_env

__all__ = ["COMMIT_SOURCE", "commit_known_at", "git_output", "work_tree_commit"]

COMMIT_SOURCE = "git-commit:"
_SHA = re.compile(r"[0-9a-f]{4,64}")


def _safe_directories() -> list[str]:
    """Read the safe.directory entries of the user's system and global git config, which the hardened env hides.

    @return (list[str]): one "-c", "safe.directory=..." pair per entry.
    """
    out: list[str] = []
    for scope in ("--system", "--global"):
        done = subprocess.run(
            ["git", "config", scope, "--get-all", "safe.directory"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=GIT_TIMEOUT,
            check=False,
        )
        for value in done.stdout.decode("utf-8", "replace").splitlines():
            out += ["-c", f"safe.directory={value}"]
    return out


def git_output(args: list[str], field: str, cwd: str | None = None) -> str:
    """Run one read-only git command in a working tree and return what it prints.

    @param args (list[str]): the git arguments.
    @param field (str): the argument or flag at fault when git fails.
    @param cwd (str | None): the working directory, or None for the current one.
    @return (str): git's standard output; raises ValidationError naming git's own message when git fails.
    """
    try:
        done = subprocess.run(
            ["git", *_safe_directories(), "-c", "core.quotePath=false", *args],
            cwd=cwd,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            env=_git_env(),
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
    return done.stdout.decode("utf-8", "replace")


def work_tree_commit(root: str) -> tuple[str, frozenset[str], frozenset[str]] | None:
    """Read the HEAD commit of the git work tree a root sits in, the files under it that match it, and those deleted.

    @param root (str): the real root directory.
    @return (tuple[str, frozenset[str], frozenset[str]] | None): the commit SHA, the root-relative paths whose content
        is the commit's, and the root-relative paths of the commit missing from the work tree, or None when the root is
        in no git work tree with a commit.
    """
    try:
        commit = git_output(["rev-parse", "--verify", "HEAD^{commit}"], "roots", root).strip()
        tracked = git_output(["ls-tree", "-r", "-z", "--name-only", "HEAD"], "roots", root).split("\0")
        changed = git_output(["diff", "--name-only", "-z", "--relative", "HEAD"], "roots", root).split("\0")
        deleted = git_output(["diff", "--name-only", "-z", "--relative", "--diff-filter=D", "HEAD"], "roots", root)
    except ValidationError:
        return None
    return commit, frozenset(tracked) - frozenset(changed), frozenset(deleted.split("\0")) - {""}


async def commit_known_at(runner: Any, ns: str, at_commit: Any, known_at: Any) -> datetime:
    """Map a git commit, or its nearest indexed ancestor, to the end of the last clean index run at it.

    @param runner (Any): graph runner.
    @param ns (str): namespace.
    @param at_commit (Any): a full or unique short commit SHA.
    @param known_at (Any): the known_at also given, which must be None.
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
