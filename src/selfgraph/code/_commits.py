from __future__ import annotations

import asyncio
import json
import os
import re
import secrets
from collections.abc import Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from .. import _ops
from .._serde import L_ENTITY, L_SOURCE_VERSION, decode_entity
from ..errors import ValidationError, mask_uri
from ..ids import canonical_entity_id, content_hash, normalize_source_text, source_version_id, type_name
from ._changes import Changes, _locate, diff_changes
from ._git import git_bytes, git_output

if TYPE_CHECKING:
    from ..client import SelfGraph

__all__ = [
    "GitCommit",
    "commit_facts",
    "commit_targets",
    "merge_commits",
    "pull_request_facts",
    "read_commits",
    "read_pull_request",
]

_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f]+")


@dataclass
class GitCommit:
    sha: str
    parents: list[str]
    author: str
    time: str
    text: str
    blobs: dict[str, str]
    changes: Changes


def _one_line(text: str, fallback: str) -> str:
    """Take the first line of a text with each run of control characters as a space, so it can name an entity.

    @param text (str): the text.
    @param fallback (str): the name to use when the line is blank.
    @return (str): the cleaned first line, or the fallback.
    """
    return _CONTROL.sub(" ", text.split("\n", 1)[0]).strip() or fallback


def _blobs(raw: str, prefix: str) -> dict[str, str]:
    """Read the path and new blob id of each file a commit touches from git's raw diff lines.

    @param raw (str): the commit's diff output.
    @param prefix (str): the prefix the root's paths take, as code.index names them.
    @return (dict[str, str]): each prefixed path with its blob after the commit, all zeros when the commit deletes it.
    """
    out: dict[str, str] = {}
    for line in raw.splitlines():
        if line.startswith(":") and "\t" in line:
            meta, path = line[1:].split("\t", 1)
            out[prefix + path] = meta.split()[3]
    return out


def _in_work_tree(root: str, config: str) -> bool:
    """Tell whether a folder is in a git working tree.

    @param root (str): the folder.
    @param config (str): the git config file, written once per run.
    @return (bool): True when git finds a working tree around the folder.
    """
    try:
        return git_output(["rev-parse", "--is-inside-work-tree"], "roots", root, config).strip() == "true"
    except ValidationError:
        return False


def read_commits(root: str, name: str, prefix: str, revisions: str, limit: int, config: str) -> list[GitCommit]:
    """Read the newest commits of a revision range that touch a folder, with the lines each one adds.

    @param root (str): a folder in a git working tree; paths are relative to it.
    @param name (str): the root as the caller gave it, for errors.
    @param prefix (str): the prefix the folder's paths take, as code.index names them.
    @param revisions (str): the revision or range git log takes, such as HEAD or main..HEAD.
    @param limit (int): the most commits to read.
    @param config (str): the git config file, written once per run.
    @return (list[GitCommit]): the commits, newest first; raises ValidationError when git fails.
    """
    if not revisions or revisions.startswith("-"):
        raise ValidationError(f"revisions must name a revision range, got {revisions!r}", field="revisions")
    marker = secrets.token_hex(16)
    fmt = f"--format=%x1e{marker}%x00%H%x00%P%x00%an%x00%cI%x00%B%x00{marker}%x00"
    args = ["log", fmt, f"--max-count={limit}", "--raw", "--no-abbrev", "--patch", "--unified=0"]
    args += ["--no-renames", "--relative", "--diff-merges=first-parent", "--no-color", "--no-ext-diff", "--no-textconv"]
    try:
        printed = git_output([*args, revisions, "--", "."], "revisions", root, config)
    except ValidationError as exc:
        if not _in_work_tree(root, config):
            raise ValidationError(f"code root {mask_uri(name)!r} is not in a git working tree") from None
        raise ValidationError(str(exc).replace(marker, "<marker>"), field=exc.field) from None
    commits: list[GitCommit] = []
    for record in printed.split(f"\x1e{marker}\x00")[1:]:
        sha, parents, author, time, rest = record.split("\x00", 4)
        message, diff = rest.split(f"\x00{marker}\x00", 1)
        found = diff_changes(diff)
        changes = Changes(
            lines={prefix + p: v for p, v in found.lines.items()},
            gaps={prefix + p: v for p, v in found.gaps.items()},
            removed={prefix + p: v for p, v in found.removed.items()},
        )
        commits.append(
            GitCommit(sha, parents.split(), author, time, message.strip() or sha, _blobs(diff, prefix), changes)
        )
    return commits


def merge_commits(logs: list[list[GitCommit]]) -> list[GitCommit]:
    """Join the commits each root read, keeping a commit several roots share once with all their paths.

    @param logs (list[list[GitCommit]]): each root's commits, newest first.
    @return (list[GitCommit]): the commits, in the order first read.
    """
    merged: dict[str, GitCommit] = {}
    for log in logs:
        for commit in log:
            seen = merged.setdefault(commit.sha, commit)
            if seen is not commit:
                seen.blobs.update(commit.blobs)
                seen.changes.lines.update(commit.changes.lines)
                seen.changes.gaps.update(commit.changes.gaps)
                seen.changes.removed.update(commit.changes.removed)
    return list(merged.values())


def read_pull_request(value: object) -> dict[str, Any] | None:
    """Check the pull request code.commits links to the commits it reads.

    @param value (object): None, or a mapping with number, title, and an optional body.
    @return (dict[str, Any] | None): the number, title, and body; raises ValidationError when malformed.
    """
    if value is None:
        return None
    if not isinstance(value, Mapping):
        raise ValidationError(
            f"pull_request must be a mapping of number, title, and body, got {type_name(value)}", field="pull_request"
        )
    unknown = sorted(set(value) - {"number", "title", "body"})
    number, title, body = value.get("number"), value.get("title"), value.get("body", "")
    title = _CONTROL.sub(" ", title) if isinstance(title, str) else title
    if unknown:
        raise ValidationError(f"pull_request has unknown key {unknown[0]!r}", field="pull_request")
    if type(number) is not int or number < 1:
        raise ValidationError(f"pull_request number must be a positive integer, got {number!r}", field="pull_request")
    if not isinstance(title, str) or not title.strip():
        raise ValidationError("pull_request title must be non-empty text", field="pull_request")
    if not isinstance(body, str):
        raise ValidationError(f"pull_request body must be text, got {type_name(body)}", field="pull_request")
    return {"number": number, "title": title.strip(), "body": body.strip()}


def _digest(text: str, facts: dict[str, Any]) -> str:
    """Digest a source's text and the facts it states, so a change to either reads as a change.

    @param text (str): the source text.
    @param facts (dict[str, Any]): the facts, before the digest is stored on their first entity.
    @return (str): the digest.
    """
    digest = {"text": content_hash(text.encode("utf-8")), "facts": facts}
    return content_hash(json.dumps(digest, sort_keys=True).encode("utf-8"))


def _worktree_blobs(root: str, prefix: str, paths: list[str], current: dict[str, str], config: str) -> dict[str, str]:
    """Find the blob git would store for each file still as the index read it, with git's line endings and filters.

    @param root (str): the folder the paths were read in.
    @param prefix (str): the prefix the folder's paths take.
    @param paths (list[str]): the prefixed paths of indexed files.
    @param current (dict[str, str]): the current version id of each indexed path.
    @param config (str): the git config file, written once per run.
    @return (dict[str, str]): the blob id of each file whose text is the indexed version, hashed by one git process.
    """
    files: dict[str, str] = {}
    for path in paths:
        name = os.path.join(root, path[len(prefix) :])
        try:
            with open(name, "rb") as handle:
                data = handle.read()
        except OSError:
            continue
        text = normalize_source_text(data.decode("utf-8", "replace"))
        if source_version_id(path, content_hash(text.encode("utf-8"))) == current[path]:
            files[path] = name
    if not files:
        return {}
    data = "".join(f"{name}\n" for name in files.values()).encode("utf-8")
    blobs = git_bytes(["hash-object", "--stdin-paths"], "revisions", root, data, config).decode("utf-8").split()
    return dict(zip(files, blobs, strict=True))


async def commit_targets(
    graph: SelfGraph, roots: list[tuple[str, str]], commits: list[GitCommit], config: str
) -> dict[str, list[str]]:
    """Find, per commit, the indexed files it touches and, where the file is still as it left it, its declarations.

    @param graph (SelfGraph): the open graph.
    @param roots (list[tuple[str, str]]): each folder read, with the prefix its paths take.
    @param commits (list[GitCommit]): the commits.
    @param config (str): the git config file, written once per run.
    @return (dict[str, list[str]]): the sorted ids of each commit's touched File entities and declarations, by sha.
    """
    reader = await graph._reader()
    ns = graph.namespace
    ids = {canonical_entity_id(f"file:{p}"): p for p in sorted({p for c in commits for p in c.blobs})}
    files = await _ops._nodes_by_id(reader, ns, L_ENTITY, list(ids))
    indexed = {ids[fid] for fid, props in files.items() if "digest" in decode_entity(props).properties}
    rows = await _ops._nodes_where(reader, ns, L_SOURCE_VERSION, "source_id", sorted(indexed))
    current = {row["source_id"]: row["id"] for row in rows if row.get("replaced_by") is None}
    worktree: dict[str, str] = {}
    for root, prefix in roots:
        paths = sorted(p for p in current if p.startswith(prefix))
        worktree.update(await asyncio.to_thread(_worktree_blobs, root, prefix, paths, current, config))
    out: dict[str, list[str]] = {}
    for commit in commits:
        touched = sorted(p for p in commit.blobs if p in indexed)
        found = {canonical_entity_id(f"file:{p}") for p in touched}
        kept = [p for p in touched if commit.blobs[p] == worktree.get(p)]
        if kept:
            lines = {p: commit.changes.lines[p] for p in kept if p in commit.changes.lines}
            gaps = {p: commit.changes.gaps[p] for p in kept if p in commit.changes.gaps}
            changed, _, _ = await _locate(graph, Changes(lines=lines, gaps=gaps), None)
            found.update(e.id for e in changed)
        out[commit.sha] = sorted(found)
    return out


def commit_facts(commit: GitCommit, text: str, targets: list[str]) -> dict[str, Any]:
    """Build the facts a commit states: its Commit entity, with a digest, and a CHANGES relation per touched target.

    @param commit (GitCommit): the commit.
    @param text (str): its message, masked when the graph redacts.
    @param targets (list[str]): the ids of the files and declarations it changes.
    @return (dict[str, Any]): the facts, as insert.facts takes them.
    """
    cid = f"commit:{commit.sha}"
    props = {"sha": commit.sha, "author": commit.author, "parents": commit.parents, "committed_at": commit.time}
    entity: dict[str, Any] = {"id": cid, "type": "Commit", "name": _one_line(text, commit.sha), "properties": props}
    relations = [
        {"from_entity": cid, "type": "CHANGES", "to_entity": target, "evidence": [{"source_id": cid}]}
        for target in targets
    ]
    facts = {"entities": [entity], "relations": relations}
    props["digest"] = _digest(text, facts)
    return facts


def pull_request_facts(pull: dict[str, Any], text: str, commits: list[GitCommit]) -> dict[str, Any]:
    """Build the facts a pull request states: its entity, with a digest, and an INCLUDES relation per commit.

    @param pull (dict[str, Any]): the checked pull request.
    @param text (str): its source text, masked when the graph redacts.
    @param commits (list[GitCommit]): the commits it includes.
    @return (dict[str, Any]): the facts, as insert.facts takes them.
    """
    pid = f"pullrequest:{pull['number']}"
    props: dict[str, Any] = {"number": pull["number"]}
    entity = {"id": pid, "type": "PullRequest", "name": _one_line(text, pid), "properties": props}
    relations = [
        {"from_entity": pid, "type": "INCLUDES", "to_entity": f"commit:{c.sha}", "evidence": [{"source_id": pid}]}
        for c in sorted(commits, key=lambda c: c.sha)
    ]
    facts = {"entities": [entity], "relations": relations}
    props["digest"] = _digest(text, facts)
    return facts
