import asyncio
import json
import os
from pathlib import Path

import pytest
from helpers import fresh_graph, mcp_session, run

from selfgraph import ValidationError
from selfgraph.cli import _code_watch, build_parser, dispatch
from selfgraph.errors import install_command

pytest.importorskip("tree_sitter_python")

FIXTURE = Path(__file__).parent / "fixtures" / "code"


def tree(root: Path, files: dict[str, str]) -> Path:
    """Write a small source tree.

    @param root (Path): the root directory.
    @param files (dict[str, str]): each relative path with its text.
    @return (Path): the root.
    """
    for path, text in files.items():
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_text(text, encoding="utf-8")
    return root


def statuses(result) -> dict[str, str]:
    """Map each file a code index changed to its status.

    @param result (CodeIndexResult): the result.
    @return (dict[str, str]): each path that is not unchanged, with its status.
    """
    return {f.path: f.status for f in result.files if f.status != "unchanged"}


def test_a_second_run_over_unchanged_files_writes_nothing():
    g = fresh_graph("code-again")
    run(g.code.index(str(FIXTURE)))
    rows = run(g.relations.list(limit=1000)).items
    since = max(r.created_at for r in rows)
    again = run(g.code.index(str(FIXTURE)))
    assert statuses(again) == {} and again.files
    diff = run(g.diff(since))
    assert (diff.entities_created, diff.relations_added, diff.relations_retired, diff.relations_revised) == (
        [],
        [],
        [],
        [],
    )


def test_edit_rename_and_delete_retire_what_the_files_no_longer_contain(tmp_path):
    root = tree(tmp_path, {"a.py": "def old():\n    pass\n", "b.py": "def keep():\n    pass\n", "c.py": "X = 1\n"})
    g = fresh_graph("code-edit")
    run(g.code.index(str(root)))
    (root / "a.py").write_text("def new():\n    pass\n", encoding="utf-8")
    (root / "b.py").rename(root / "d.py")
    (root / "c.py").unlink()
    result = run(g.code.index(str(root)))
    assert statuses(result) == {"a.py": "updated", "b.py": "removed", "c.py": "removed", "d.py": "added"}
    removed = {f.path: f.source_diff.retired for f in result.files if f.status == "removed"}
    assert len(removed["b.py"]) == 1 and removed["c.py"] == []
    contains = {r.to_entity for r in run(g.relations.list(type="CONTAINS", limit=100)).items}
    assert contains == {"function:a.py:new", "function:d.py:keep"}
    old = run(g.relations.list(to_entity="function:a.py:old", include_invalidated=True)).items
    assert [r.invalidated_at is not None for r in old] == [True]
    assert [h.id for h in run(g.search("old keep", kinds=["entity"])).hits] == ["function:d.py:keep"]
    (root / "d.py").unlink()
    kept = run(g.code.index(str(root), remove_missing=False))
    assert statuses(kept) == {} and run(g.relations.list(to_entity="function:d.py:keep")).items
    with pytest.raises(ValidationError, match="remove_missing must be a boolean"):
        run(g.code.index(str(root), remove_missing="no"))


def test_code_index_runs_when_git_is_not_on_the_path(tmp_path, monkeypatch, capsys):
    root = tree(tmp_path, {"a.py": "def a():\n    pass\n"})
    monkeypatch.setenv("PATH", str(tmp_path / "no-git-here"))
    g = fresh_graph("code-no-git")
    run(dispatch(g, build_parser().parse_args(["code", "index", str(root), "--language", "python"])))
    assert [f["status"] for f in json.loads(capsys.readouterr().out)["files"]] == ["added"]


def test_cli_code_index_runs_once_watches_and_rejects_a_bad_limit(tmp_path, capsys):
    root = tree(tmp_path, {"a.py": "def a():\n    pass\n", "b.py": "def b():\n    pass\n"})
    g = fresh_graph("code-cli")
    run(dispatch(g, build_parser().parse_args(["code", "index", str(root), "--language", "python"])))
    assert [f["status"] for f in json.loads(capsys.readouterr().out)["files"]] == ["added", "added"]
    watched = fresh_graph("code-watch")
    lines = _code_watch(
        watched, build_parser().parse_args(["code", "index", "--watch", "--watch-interval", "0.01", str(root)])
    )
    assert [run(anext(lines)) for _ in range(2)] == [
        "added a.py (1 added, 0 kept, 0 retired)",
        "added b.py (1 added, 0 kept, 0 retired)",
    ]
    (root / "a.py").write_text("def a():\n    pass\n\n\ndef c():\n    pass\n", encoding="utf-8")
    assert run(asyncio.wait_for(anext(lines), 10)) == "updated a.py (1 added, 1 kept, 0 retired)"
    run(lines.aclose())
    with pytest.raises(ValidationError, match=r"^--limit-files expects an integer, got 'x'$") as bad:
        build_parser().parse_args(["code", "index", str(root), "--limit-files", "x"])
    assert bad.value.field == "limit_files"


def test_mcp_index_code_reads_only_inside_the_working_directory(tmp_path, monkeypatch):
    root = tree(tmp_path / "project", {"src/a.py": "def a():\n    pass\n"})
    monkeypatch.chdir(root)
    with mcp_session(prefix="mcp-code") as srv:
        summary = run(srv.index_code(paths=["src"]))
        assert summary["roots"] == [os.path.realpath(root / "src")]
        assert summary["counts"] == {"added": 1, "updated": 0, "unchanged": 0, "removed": 0}
        assert summary["changed"] == [{"path": "a.py", "status": "added", "entities": 2, "relations": 1}]
        assert run(srv.index_code())["counts"]["removed"] == 1
        for outside in ("..", str(tmp_path), "src/../.."):
            with pytest.raises(ValidationError, match=f"; {outside!r} is outside it$"):
                run(srv.index_code(paths=[outside]))
        for base in (os.path.expanduser("~"), os.sep):
            monkeypatch.chdir(base)
            with pytest.raises(ValidationError, match="which is the home or filesystem root here"):
                run(srv.index_code())


def test_only_a_language_or_grammar_skip_keeps_its_index_and_a_run_without_grammars_warns(tmp_path, monkeypatch):
    root = tree(tmp_path, {"a.py": "def a():\n    b()\n\n\ndef b():\n    pass\n"})
    g = fresh_graph("code-skip")
    run(g.code.index(str(root)))
    before = len(run(g.relations.list(limit=100)).items)
    other = run(g.code.index(str(root), languages=["go"]))
    assert [(s.path, s.reason) for s in other.skipped] == [("a.py", "not_selected")]
    assert (statuses(other), other.warnings) == ({}, [])
    monkeypatch.setattr("selfgraph.code._index.available", lambda language: False)
    bare = run(g.code.index(str(root)))
    assert [(s.path, s.reason) for s in bare.skipped] == [("a.py", "grammar_missing")] and statuses(bare) == {}
    assert [(w.code, w.message) for w in bare.warnings] == [
        (
            "grammar_missing",
            "no file was parsed because no grammar is installed for Python; install them with "
            f"{install_command('code')} in Python, or npm install web-tree-sitter and the grammar packages of your "
            "languages in TypeScript",
        )
    ]
    monkeypatch.undo()
    assert len(run(g.relations.list(limit=100)).items) == before > 0
    (root / "a.py").unlink()
    assert statuses(run(g.code.index(str(root)))) == {"a.py": "removed"}
    tree(root, {"b.py": "def b():\n    c()\n\n\ndef c():\n    pass\n", "d.py": "def d():\n    pass\n"})
    run(g.code.index(str(root)))
    (root / "b.py").write_text("def e():\n    pass\n" + "#" * 200, encoding="utf-8")
    (root / "d.py").write_bytes(b"\x00\x01\x02")
    changed = run(g.code.index(str(root), limits={"file_bytes": 100}))
    assert sorted((s.path, s.reason) for s in changed.skipped) == [("b.py", "too_large"), ("d.py", "binary")]
    assert statuses(changed) == {"b.py": "removed", "d.py": "removed"}
    assert run(g.relations.list(limit=100)).items == []


@pytest.mark.skipif(
    os.name == "nt" or not hasattr(os, "geteuid") or os.geteuid() == 0,
    reason="permissions do not bind root or Windows",
)
def test_unreadable_files_and_directories_keep_their_index_and_relations(tmp_path):
    root = tree(
        tmp_path,
        {
            "a.py": "def top():\n    pass\n",
            "locked.py": "def helper():\n    pass\n\n\ndef caller():\n    helper()\n",
            "shut/c.py": "def inside():\n    leaf()\n\n\ndef leaf():\n    pass\n",
            "listed/b.py": "def outer():\n    inner()\n\n\ndef inner():\n    pass\n",
            "listed/inner/x.py": "def nested():\n    leaflet()\n\n\ndef leaflet():\n    pass\n",
            "shut/sub/d.py": "def deep():\n    pass\n",
            "shut_other/gone.py": "def gone():\n    pass\n",
            "locked.py_extra.py": "def extra():\n    pass\n",
        },
    )
    g = fresh_graph("code-unreadable")
    run(g.code.index(str(root)))
    before = len(run(g.relations.list(limit=100)).items)
    assert before > 0
    (root / "locked.py").chmod(0)
    (root / "shut").chmod(0)
    (root / "listed").chmod(0o444)
    try:
        kept = run(g.code.index(str(root)))
        assert [(s.path, s.reason) for s in kept.skipped] == [
            ("listed/b.py", "unreadable"),
            ("listed/inner", "unreadable"),
            ("locked.py", "unreadable"),
        ]
        assert [(n.path, n.code) for n in kept.notices] == [("shut", "unreadable_directory")]
        assert statuses(kept) == {}
        assert kept.totals.files["removed"] == 0
        assert len(run(g.relations.list(limit=100)).items) == before
        (root / "shut_other" / "gone.py").unlink()
        (root / "locked.py_extra.py").unlink()
        pruned = run(g.code.index(str(root)))
        assert statuses(pruned) == {"shut_other/gone.py": "removed", "locked.py_extra.py": "removed"}
        assert len(run(g.relations.list(limit=100)).items) == before - 2
    finally:
        (root / "locked.py").chmod(0o644)
        (root / "shut").chmod(0o755)
        (root / "listed").chmod(0o755)
    restored = run(g.code.index(str(root)))
    assert (statuses(restored), restored.skipped, restored.notices) == ({}, [], [])
    assert len(run(g.relations.list(limit=100)).items) == before - 2
