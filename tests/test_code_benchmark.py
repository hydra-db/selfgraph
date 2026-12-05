import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

pytest.importorskip("tree_sitter_python")

REPO = Path(__file__).resolve().parents[1]
SCRIPT = REPO / "benchmarks" / "code" / "resolve_accuracy.py"
BASIC = REPO / "tests" / "fixtures" / "code-resolve" / "py" / "basic"
TOY_GO = REPO / "tests" / "fixtures" / "code-scip" / "go"
TOY_GO_ANSWERS = [
    (7, 49, 68, ("main.go", 5, 6, "Greeter")),
    (11, 28, 36, None),
    (14, 7, 22, ("main.go", 7, 6, "NewGreeter")),
    (15, 2, 11, ("main.go", 9, 19, "Greet")),
    (16, 2, 10, ("main.go", 11, 6, "helper")),
    (17, 7, 28, ("shape/shape.go", 3, 6, "Square")),
    (18, 6, 14, ("shape/shape.go", 5, 17, "Area")),
    (20, 2, 5, None),
]
ANSWERS = [
    ("main.py", 7, "helper()", ("a.py", 1, "helper")),
    ("main.py", 7, "w.run()", ("a.py", 6, "run")),
    ("main.py", 7, "util.tweak()", None),
    ("main.py", 11, "store.render()", ("a.py", 6, "run")),
    ("main.py", 19, "service.save()", ("b/util.py", 6, "save")),
]


def _at(path: str, line: int, text: str) -> tuple[int, int]:
    """Find where a text first starts on a line of a fixture file.

    @param path (str): the file, relative to the fixture root.
    @param line (int): the 1-based line.
    @param text (str): the text to find.
    @return (tuple[int, int]): the line and the 1-based column.
    """
    return line, (BASIC / path).read_text("utf-8").split("\n")[line - 1].index(text) + 1


def test_resolve_accuracy_scores_the_resolver_against_a_reference_file(tmp_path):
    rows = []
    for path, line, call, target in ANSWERS:
        _, column = _at(path, line, call)
        row = {"file": path, "line": line, "column": column, "end_line": line, "end_column": column + len(call)}
        if target is None:
            row["target_file"] = None
        else:
            target_line, target_column = _at(*target)
            row.update(
                target_file=target[0], target_line=target_line, target_column=target_column, target_name=target[2]
            )
        rows.append(row)
    reference = tmp_path / "reference.json"
    reference.write_text(json.dumps(rows), "utf-8")
    out = tmp_path / "figures.json"

    done = subprocess.run(
        [sys.executable, str(SCRIPT), str(BASIC), "--reference", str(reference), "--json", str(out)],
        capture_output=True,
        text=True,
        cwd=REPO,
        check=False,
    )

    assert done.returncode == 0, done.stderr
    figures = json.loads(out.read_text("utf-8"))
    assert figures == json.loads(done.stdout)
    assert {key: figures[key] for key in ("calls", "files", "reference_resolved", "selfgraph_resolved")} == {
        "calls": 5,
        "files": 3,
        "reference_resolved": 4,
        "selfgraph_resolved": 4,
    }
    assert (figures["agree"], figures["disagree"], figures["unverified"]) == (2, 1, 1)
    assert (figures["precision"], figures["precision_strict"], figures["recall"]) == (66.7, 50.0, 50.0)
    assert (figures["edge_precision"], figures["edge_recall"], figures["honest_rate"]) == (50.0, 50.0, 80.0)
    examples = [json.loads(line) for line in done.stderr.splitlines()]
    assert examples == [
        {"call": "main.py:7", "callee": "util.tweak", "ours": "function:b/util.py:tweak", "reference": None},
        {
            "call": "main.py:11",
            "callee": "store.render",
            "ours": "method:a.py:widget.render",
            "reference": "method:a.py:widget.run",
        },
        {"call": "main.py:19", "callee": "service.save", "ours": None, "reference": "method:b/util.py:repo.save"},
    ]


def test_corpus_pins_each_repository_to_a_full_commit():
    from selfgraph.code._languages import LANGUAGES

    repos = json.loads((SCRIPT.parent / "corpus.json").read_text("utf-8"))["repos"]

    assert len({repo["name"] for repo in repos}) == len(repos) >= 2
    assert {repo["reference"] for repo in repos} == {"jedi", "checker", "scip"}
    for repo in repos:
        assert re.fullmatch(r"https://github\.com/[\w.-]+/[\w.-]+", repo["url"]), repo
        assert re.fullmatch(r"[0-9a-f]{40}", repo["commit"]), repo
        assert repo["reference"] in ("jedi", "checker", "scip"), repo
        assert repo["languages"] and set(repo["languages"]) <= set(LANGUAGES), repo
        assert not repo["root"].startswith("/") and ".." not in repo["root"].split("/"), repo
        assert ("indexer" in repo) == (repo["reference"] == "scip"), repo


def test_corpus_pins_each_scip_indexer_image_and_writes_one_index():
    repos = json.loads((SCRIPT.parent / "corpus.json").read_text("utf-8"))["repos"]
    scip = [repo for repo in repos if repo["reference"] == "scip"]

    assert {language for repo in scip for language in repo["languages"]} >= {"go", "rust", "java", "c_sharp", "php"}
    for repo in scip:
        indexer = repo["indexer"]
        assert set(indexer) <= {"image", "command", "platform", "dir"}, repo
        assert re.fullmatch(r"[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}", indexer["image"]), repo
        assert "/out/index.scip" in indexer["command"], repo
        assert not indexer.get("dir", ".").startswith("/") and ".." not in indexer.get("dir", ".").split("/"), repo


def test_scip_reference_answers_each_parsed_call_from_a_checked_in_index():
    sys.path.insert(0, str(SCRIPT.parent))
    import resolve_accuracy as ra
    import scip_reference

    rows = scip_reference.reference_rows(
        ra.build(str(TOY_GO), ["go"]), scip_reference.read_index(str(TOY_GO / "index.scip"))
    )

    expected = []
    for line, column, end, target in TOY_GO_ANSWERS:
        row = {"file": "main.go", "line": line, "column": column, "end_line": line, "end_column": end}
        if target is None:
            row["target_file"] = None
        else:
            row.update(target_file=target[0], target_line=target[1], target_column=target[2], target_name=target[3])
        expected.append(row)
    assert rows == expected


def test_scip_reference_reads_symbol_names_constructors_and_macros():
    sys.path.insert(0, str(SCRIPT.parent))
    import scip_reference

    init = "semanticdb maven . . org/example/Widget#`<init>`(+1)."
    ctor = "scip-dotnet nuget . . Example/Widget#`.ctor`()."
    same = "cxx . . $ example/Widget#Widget(9f2c)."
    method = "cxx . . $ example/Widget#draw(1a2b)."

    assert [scip_reference.constructed(s) for s in (init, ctor, same, method)] == [
        "semanticdb maven . . org/example/Widget#",
        "scip-dotnet nuget . . Example/Widget#",
        "cxx . . $ example/Widget#",
        method,
    ]
    assert scip_reference.symbol_name(method) == "draw"
    assert scip_reference.symbol_name("scip-go gomod example.com/toy . `example.com/toy`/Greeter#") == "Greeter"
    assert scip_reference.symbol_name("local 4") is None
    assert scip_reference.pick([method, "cxx . . $ other#draw(77)."], "draw") == [method, "cxx . . $ other#draw(77)."]
    assert scip_reference.pick([method, "cxx . . $ Value#"], "draw") == [method]
    assert scip_reference.pick(["cxx . . $ `lib.h:12:9`!", "cxx . . $ Value#"], "setobj") is None


def test_run_corpus_scores_a_scip_repository_from_a_cached_index(tmp_path):
    origin = tmp_path / "origin"
    shutil.copytree(TOY_GO, origin, ignore=shutil.ignore_patterns("index.scip"))
    git = ["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]
    for args in (["init", "-q"], ["add", "."], ["commit", "-q", "-m", "fixture"]):
        subprocess.run([*git, *args], cwd=origin, check=True)
    commit = subprocess.run(["git", "rev-parse", "HEAD"], cwd=origin, check=True, capture_output=True, text=True)
    sha = commit.stdout.strip()
    cache = tmp_path / "cache"
    cache.mkdir()
    shutil.copy(TOY_GO / "index.scip", cache / f"toy-{sha[:12]}.scip")
    indexer = {"image": "example/none:0@sha256:" + "0" * 64, "command": "false /out/index.scip"}
    entry = {"name": "toy", "url": str(origin), "commit": sha, "root": ".", "languages": ["go"], "indexer": indexer}
    corpus = tmp_path / "corpus.json"
    corpus.write_text(json.dumps({"repos": [{**entry, "reference": "scip"}]}), "utf-8")
    out = tmp_path / "results.json"

    done = subprocess.run(
        [sys.executable, str(SCRIPT.parent / "run_corpus.py"), "--corpus", str(corpus)]
        + ["--cache", str(cache), "--json", str(out)],
        capture_output=True,
        text=True,
        cwd=REPO,
        check=False,
    )

    assert done.returncode == 0, done.stderr
    assert done.stdout.strip().splitlines()[2].startswith(f"| [toy]({origin}) at `{sha[:7]}` | scip-go | 2 | 6 |")
    [row] = json.loads(out.read_text("utf-8"))["results"]
    assert (row["reference"], row["tool"], row["tool_version"]) == ("scip", "scip-go", "0.2.10")
    assert (row["calls"], row["reference_resolved"]) == (8, 6)


def test_run_corpus_clones_a_pinned_repository_and_scores_it(tmp_path):
    pytest.importorskip("jedi")
    origin = tmp_path / "origin"
    shutil.copytree(BASIC, origin)
    git = ["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"]
    for args in (["init", "-q"], ["add", "."], ["commit", "-q", "-m", "fixture"]):
        subprocess.run([*git, *args], cwd=origin, check=True)
    commit = subprocess.run(["git", "rev-parse", "HEAD"], cwd=origin, check=True, capture_output=True, text=True)
    sha = commit.stdout.strip()
    for args in (["rm", "-q", "a.py"], ["commit", "-q", "-m", "later"]):
        subprocess.run([*git, *args], cwd=origin, check=True)
    entry = {"name": "basic", "url": str(origin), "commit": sha, "root": ".", "languages": ["python"]}
    corpus = tmp_path / "corpus.json"
    corpus.write_text(json.dumps({"repos": [{**entry, "reference": "jedi"}]}), "utf-8")
    out = tmp_path / "results.json"

    done = subprocess.run(
        [sys.executable, str(SCRIPT.parent / "run_corpus.py"), "--corpus", str(corpus)]
        + ["--cache", str(tmp_path / "cache"), "--json", str(out), "--only", "basic"],
        capture_output=True,
        text=True,
        cwd=REPO,
        check=False,
    )

    assert done.returncode == 0, done.stderr
    lines = done.stdout.strip().splitlines()
    assert lines[0].startswith("| Root | Reference | Files | Reference resolved | Precision |")
    assert len(lines) == 3 and lines[2].startswith(f"| [basic]({origin}) at `{sha[:7]}` | Jedi | 3 |")
    results = json.loads(out.read_text("utf-8"))
    assert set(results) == {"date", "selfgraph_commit", "jedi", "typescript", "results"}
    [row] = results["results"]
    assert (row["name"], row["commit"], row["files"]) == ("basic", sha, 3)
    assert row["calls"] > 0 and row["reference_resolved"] > 0 and row["selfgraph_resolved"] > 0
