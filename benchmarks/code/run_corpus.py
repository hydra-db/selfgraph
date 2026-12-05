from __future__ import annotations

import argparse
import io
import json
import os
import subprocess
import sys
import tarfile
import time
from pathlib import Path
from typing import Any

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import resolve_accuracy as ra  # noqa: E402
import scip_reference as scip  # noqa: E402

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
TS_LANGUAGES = ["typescript", "tsx", "javascript"]
REFERENCES = {"jedi": "Jedi", "checker": "checker", "scip": "SCIP"}
COLUMNS = (
    ("Reference resolved", "reference_resolved"),
    ("Precision", "precision"),
    ("Strict precision", "precision_strict"),
    ("Recall", "recall"),
    ("Edge recall", "edge_recall"),
)


def _git(args: list[str], cwd: Path, check: bool = True) -> subprocess.CompletedProcess[str]:
    """Run a git command quietly.

    @param args (list[str]): the arguments after the executable.
    @param cwd (Path): the working directory.
    @param check (bool): raise on a non-zero exit when True.
    @return (subprocess.CompletedProcess[str]): the finished process.
    """
    return subprocess.run(["git", *args], cwd=cwd, check=check, capture_output=True, text=True)


def checkout(entry: dict[str, Any], cache: Path) -> Path:
    """Fetch one corpus repository at its pinned commit into the cache, reusing an earlier checkout.

    @param entry (dict[str, Any]): the corpus entry.
    @param cache (Path): the cache directory.
    @return (Path): the checkout directory.
    """
    dest = cache / entry["name"]
    head = _git(["rev-parse", "HEAD"], dest, check=False) if (dest / ".git").exists() else None
    if head is not None and head.stdout.strip() == entry["commit"]:
        return dest
    dest.mkdir(parents=True, exist_ok=True)
    if head is None:
        _git(["init", "-q"], dest)
        _git(["remote", "add", "origin", entry["url"]], dest)
    if _git(["fetch", "-q", "--depth", "1", "origin", entry["commit"]], dest, check=False).returncode:
        _git(["fetch", "-q", "origin"], dest)
    _git(["checkout", "-q", "--force", entry["commit"]], dest)
    return dest


def _docker(args: list[str], data: bytes | None = None) -> str:
    """Run a docker command, raising with the end of its output when it fails.

    @param args (list[str]): the arguments after the executable.
    @param data (bytes | None): what to pass on its standard input.
    @return (str): its standard output.
    """
    done = subprocess.run(["docker", *args], input=data, capture_output=True, check=False)
    if done.returncode:
        output = (done.stdout + done.stderr).decode("utf-8", "replace")
        raise RuntimeError(f"docker {args[0]} failed ({done.returncode}):\n{output[-4000:]}")
    return done.stdout.decode("utf-8", "replace")


def _tar(checkout: Path) -> bytes:
    """Pack a checkout, without its git directory, as a tar stream rooted at src/.

    @param checkout (Path): the checkout directory.
    @return (bytes): the tar archive.
    """
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w") as tar:
        tar.add(checkout, arcname="src", filter=lambda info: None if "/.git" in f"/{info.name}/" else info)
    return stream.getvalue()


def scip_index(entry: dict[str, Any], checkout: Path, cache: Path) -> Path:
    """Build a repository's SCIP index in its pinned indexer image, reusing an earlier index of the same commit.

    @param entry (dict[str, Any]): the corpus entry, with an "indexer" holding "image", "command", and optionally
        "platform" and "dir" (where the command runs, relative to the checkout).
    @param checkout (Path): the checkout directory.
    @param cache (Path): the cache directory.
    @return (Path): the index file.
    """
    indexer = entry["indexer"]
    out = cache / f"{entry['name']}-{entry['commit'][:12]}.scip"
    if out.exists():
        return out
    script = f"mkdir -p /out && cd /src/{indexer.get('dir', '.')} && {indexer['command']}"
    platform = ["--platform", indexer["platform"]] if indexer.get("platform") else []
    container = _docker(["create", *platform, "--entrypoint", "/bin/sh", indexer["image"], "-c", script]).strip()
    try:
        _docker(["cp", "-", f"{container}:/"], _tar(checkout))
        _docker(["start", "-a", container])
        _docker(["cp", f"{container}:/out/index.scip", str(out)])
    finally:
        subprocess.run(["docker", "rm", "-f", container], capture_output=True, check=False)
    return out


def measure(
    name: str,
    root: Path,
    languages: list[str],
    reference: str,
    args: argparse.Namespace,
    index: tuple[Path, str] | None = None,
) -> dict[str, Any]:
    """Score SelfGraph's call resolution on one root against its reference resolver.

    @param name (str): the label for the root.
    @param root (Path): the source root.
    @param languages (list[str]): the language ids to read.
    @param reference (str): "jedi", "checker", or "scip".
    @param args (argparse.Namespace): the parsed flags.
    @param index (tuple[Path, str] | None): for "scip", the index file and the root relative to where it was built.
    @return (dict[str, Any]): the figures.
    """
    started = time.perf_counter()
    project = ra.build(str(root), languages)
    tool = version = None
    if reference == "jedi":
        answers = ra.jedi_reference(project, args.max_files, args.max_calls)
    elif index is not None:
        read = scip.read_index(str(index[0]))
        tool, version = read.tool, read.version
        out = args.cache / f"{name}.reference.json"
        out.write_text(json.dumps(scip.reference_rows(project, read, index[1])) + "\n", "utf-8")
        answers = ra.file_reference(project, str(out))
    else:
        out = args.cache / f"{name}.reference.json"
        subprocess.run(
            ["node", str(HERE / "ts_reference.mjs"), str(root), str(out)], cwd=REPO, check=True, capture_output=True
        )
        answers = ra.file_reference(project, str(out))
    tally = ra.score(project, answers, args.examples)
    for example in tally.examples:
        print(json.dumps({"root": name, **example}), file=sys.stderr)
    return {
        "name": name,
        "reference": reference,
        "tool": tool,
        "tool_version": version,
        "files": len(project.files),
        **ra.summary(tally),
        "seconds": round(time.perf_counter() - started, 1),
    }


def _cell(value: Any) -> str:
    """Format one figure for the markdown table.

    @param value (Any): a count, a percentage, or None.
    @return (str): the cell text.
    """
    if value is None:
        return "n/a"
    return f"{value:.1f}%" if isinstance(value, float) else f"{value:,}"


def table(rows: list[dict[str, Any]]) -> str:
    """Render the figures as one markdown table.

    @param rows (list[dict[str, Any]]): the figures per root, with a "label" for the first column.
    @return (str): the table.
    """
    head = ["Root", "Reference", "Files", *(title for title, _ in COLUMNS)]
    lines = ["| " + " | ".join(head) + " |", "|" + "|".join("---" for _ in head) + "|"]
    for row in rows:
        cells = [row["label"], row.get("tool") or REFERENCES[row["reference"]], _cell(row["files"])]
        cells += [_cell(row[key]) for _, key in COLUMNS]
        lines.append("| " + " | ".join(cells) + " |")
    return "\n".join(lines)


def _version(command: list[str]) -> str | None:
    """Read a tool version, or None when the tool is missing.

    @param command (list[str]): the command that prints it.
    @return (str | None): the version.
    """
    try:
        done = subprocess.run(command, cwd=REPO, capture_output=True, text=True, check=True)
    except (OSError, subprocess.CalledProcessError):
        return None
    return done.stdout.strip()


def main(argv: list[str] | None = None) -> None:
    """Parse the flags, measure every selected corpus root, and print the table.

    @param argv (list[str] | None): the arguments, or None for the command line.
    @return (None): nothing.
    """
    parser = argparse.ArgumentParser(description="Measure SelfGraph call resolution across a pinned corpus.")
    parser.add_argument("--corpus", type=Path, default=HERE / "corpus.json", help="the corpus file")
    parser.add_argument(
        "--cache",
        type=Path,
        default=Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "selfgraph-code-corpus",
        help="where repositories are cloned",
    )
    parser.add_argument("--only", action="append", help="measure only this repository; repeat for several")
    parser.add_argument("--self", action="store_true", help="also measure this checkout's own roots")
    parser.add_argument("--max-files", type=ra._positive, default=400, help="the most files Jedi is asked about")
    parser.add_argument("--max-calls", type=ra._positive, default=400, help="the most calls per file for Jedi")
    parser.add_argument("--examples", type=int, default=20, help="disagreements to print per root")
    parser.add_argument("--json", type=Path, default=Path("corpus-results.json"), help="where to write the figures")
    args = parser.parse_args(argv)
    entries = json.loads(args.corpus.read_text("utf-8"))["repos"]
    if args.only:
        unknown = set(args.only) - {entry["name"] for entry in entries}
        if unknown:
            parser.error(f"unknown repositories: {', '.join(sorted(unknown))}")
        entries = [entry for entry in entries if entry["name"] in args.only]
    args.cache.mkdir(parents=True, exist_ok=True)
    rows = []
    if args.self:
        for name, root, languages, reference in (
            ("selfgraph", "src/selfgraph", ["python"], "jedi"),
            ("selfgraph-ts", "typescript/src", TS_LANGUAGES, "checker"),
        ):
            row = measure(name, REPO / root, languages, reference, args)
            rows.append({**row, "label": f"`{root}` (this repository)"})
    for entry in entries:
        dest = checkout(entry, args.cache)
        index = None
        if entry["reference"] == "scip":
            prefix = os.path.relpath(dest / entry["root"], dest / entry["indexer"].get("dir", "."))
            index = (scip_index(entry, dest, args.cache), prefix)
        row = measure(entry["name"], dest / entry["root"], entry["languages"], entry["reference"], args, index)
        where = "" if entry["root"] == "." else f" `{entry['root']}`"
        label = f"[{entry['name']}]({entry['url']}){where} at `{entry['commit'][:7]}`"
        rows.append({**row, "label": label, "url": entry["url"], "commit": entry["commit"], "root": entry["root"]})
    meta = {
        "date": time.strftime("%Y-%m-%d"),
        "selfgraph_commit": _version(["git", "rev-parse", "--short", "HEAD"]),
        "jedi": _version([sys.executable, "-c", "import jedi; print(jedi.__version__)"]),
        "typescript": _version(["node", "-p", "require('./typescript/node_modules/typescript').version"]),
    }
    args.json.write_text(json.dumps({**meta, "results": rows}, indent=2) + "\n", "utf-8")
    print(table(rows))


if __name__ == "__main__":
    main()
