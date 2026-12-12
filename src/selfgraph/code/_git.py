from __future__ import annotations

import subprocess

from ..errors import ValidationError
from ._remote import GIT_TIMEOUT, _git_env

__all__ = ["git_output"]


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
