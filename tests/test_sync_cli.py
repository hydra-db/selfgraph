import asyncio
import json
import os

import pytest
from helpers import cli, fresh_graph, run

from selfgraph import ValidationError
from selfgraph.cli import _watch, build_parser, dispatch
from selfgraph.runtime import sync_glob as _glob


def test_globs_span_directories_only_with_double_star():
    deep, top = _glob("**/*.md"), _glob("*.md")
    assert [bool(deep.fullmatch(p)) for p in ("a.md", "x/y/a.md", "a.mdx", "a.txt")] == [True, True, False, False]
    assert [bool(top.fullmatch(p)) for p in ("a.md", "x/a.md")] == [True, False]
    assert _glob("notes/?.txt").fullmatch("notes/a.txt") and not _glob("notes/?.txt").fullmatch("notes/ab.txt")


def test_cli_sync_reads_text_files_and_skips_what_is_not_utf8(capsys, caplog, tmp_path):
    (tmp_path / "notes").mkdir()
    (tmp_path / ".hidden").mkdir()
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (tmp_path / "notes" / "b.txt").write_text("Bob knows Carol.", encoding="utf-8")
    (tmp_path / ".hidden" / "c.md").write_text("Dan met Erin.", encoding="utf-8")
    (tmp_path / "d.json").write_text("Dan met Erin.", encoding="utf-8")
    (tmp_path / "bad.md").write_bytes(b"Caf\xe9 au lait")
    (tmp_path / "empty.md").write_text(" \n", encoding="utf-8")
    g = fresh_graph("sync-cli", extraction="regex")
    run(dispatch(g, build_parser().parse_args(["sync", str(tmp_path)])))
    printed = capsys.readouterr()
    out = json.loads(printed.out)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [("a.md", "added"), ("notes/b.txt", "added")]
    assert [(w["code"], w["source_id"], w["message"]) for w in out["warnings"][:1]] == [
        ("source_skipped", "bad.md", "bad.md was skipped: it is not valid UTF-8 text"),
    ]
    assert "empty.md" not in [w["source_id"] for w in out["warnings"]]
    assert "source_skipped: bad.md was skipped: it is not valid UTF-8 text" in caplog.messages
    (tmp_path / "a.md").unlink()
    out = cli(g, ["sync", str(tmp_path), "--glob", "*.md", "--remove-missing"], capsys)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [("a.md", "removed")]
    out = cli(g, ["sync", str(tmp_path), "--glob", "**/*.zz", "--remove-missing"], capsys)
    assert out["sources"] == []


@pytest.mark.skipif(os.name == "nt" or os.geteuid() == 0, reason="needs POSIX permissions as a non-root user")
def test_cli_sync_skips_an_unreadable_directory_and_retires_nothing(capsys, tmp_path):
    (tmp_path / "locked").mkdir()
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (tmp_path / "b.md").write_text("Bob knows Carol.", encoding="utf-8")
    (tmp_path / "locked" / "c.md").write_text("Dan met Erin.", encoding="utf-8")
    g = fresh_graph("sync-cli-locked", extraction="regex")
    cli(g, ["sync", str(tmp_path)], capsys)
    (tmp_path / "b.md").unlink()
    (tmp_path / "locked").chmod(0)
    try:
        out = cli(g, ["sync", str(tmp_path), "--remove-missing"], capsys)
    finally:
        (tmp_path / "locked").chmod(0o755)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [("a.md", "unchanged")]
    assert [(w["code"], w["source_id"], w["message"]) for w in out["warnings"]] == [
        ("source_skipped", None, "locked/ was skipped: it cannot be read"),
    ]
    out = cli(g, ["sync", str(tmp_path), "--remove-missing"], capsys)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [
        ("a.md", "unchanged"),
        ("b.md", "removed"),
        ("locked/c.md", "unchanged"),
    ]


@pytest.mark.skipif(os.name == "nt", reason="needs a newline in a file name")
def test_cli_sync_remove_missing_passes_over_an_odd_name_it_does_not_match(capsys, tmp_path):
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (tmp_path / "b.md").write_text("Bob knows Carol.", encoding="utf-8")
    (tmp_path / "c.txt").write_text("Dan met Erin.", encoding="utf-8")
    (tmp_path / "pic\nx.png").write_bytes(b"png")
    g = fresh_graph("sync-cli-odd", extraction="regex")
    cli(g, ["sync", str(tmp_path)], capsys)
    (tmp_path / "b.md").unlink()
    out = cli(g, ["sync", str(tmp_path), "--glob", "*.md", "--remove-missing"], capsys)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [("a.md", "unchanged"), ("b.md", "removed")]


@pytest.mark.skipif(os.name == "nt" or os.geteuid() == 0, reason="needs POSIX permissions as a non-root user")
def test_cli_sync_warns_on_a_matched_file_it_cannot_stat_and_keeps_it(capsys, tmp_path):
    (tmp_path / "shut").mkdir()
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (tmp_path / "b.md").write_text("Bob knows Carol.", encoding="utf-8")
    (tmp_path / "shut" / "c.md").write_text("Dan met Erin.", encoding="utf-8")
    g = fresh_graph("sync-cli-shut", extraction="regex")
    cli(g, ["sync", str(tmp_path)], capsys)
    (tmp_path / "b.md").unlink()
    (tmp_path / "shut").chmod(0o644)
    try:
        out = cli(g, ["sync", str(tmp_path), "--remove-missing"], capsys)
    finally:
        (tmp_path / "shut").chmod(0o755)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [("a.md", "unchanged"), ("b.md", "removed")]
    assert [(w["source_id"], w["message"]) for w in out["warnings"] if w["code"] == "source_skipped"] == [
        ("shut/c.md", "shut/c.md was skipped: it cannot be read"),
    ]


def test_cli_sync_retires_an_emptied_file_and_leaves_other_sources(capsys, tmp_path):
    notes, other = tmp_path / "notes", tmp_path / "other"
    notes.mkdir()
    other.mkdir()
    (notes / "a.md").write_text("Ann Lee works at Acme Corp.", encoding="utf-8")
    (other / "b.md").write_text("Cy Fox works at Initech.", encoding="utf-8")
    g = fresh_graph("sync-cli-scope", extraction="regex")
    cli(g, ["insert", "text", "Bob Ray works at Globex Inc.", "--source-id", "elsewhere/manual.txt"], capsys)
    cli(g, ["sync", str(notes)], capsys)
    cli(g, ["sync", str(other)], capsys)
    (notes / "a.md").write_text("", encoding="utf-8")
    out = cli(g, ["sync", str(notes), "--remove-missing"], capsys)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [("a.md", "removed")]
    current = {r.from_entity for r in run(g.relations.list()).items if r.is_current}
    assert current == {"thing:bob-ray", "thing:cy-fox"}


def test_cli_sync_rejects_a_missing_directory_and_a_bad_interval(tmp_path):
    g = fresh_graph("sync-cli-bad", extraction="regex")
    with pytest.raises(ValidationError, match="is not a directory$") as missing:
        cli(g, ["sync", str(tmp_path / "nope")], None)
    assert missing.value.field == "directory"
    with pytest.raises(ValidationError, match=r"^--watch expects a positive number of seconds, got '0'$") as bad:
        build_parser().parse_args(["sync", str(tmp_path), "--watch", "0"])
    assert bad.value.field == "watch"


def test_watch_syncs_a_changed_file(tmp_path):
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (tmp_path / "b.md").write_text("Bob knows Carol.", encoding="utf-8")
    g = fresh_graph("sync-watch", extraction="regex")
    args = build_parser().parse_args(["sync", str(tmp_path), "--watch", "0.01"])
    lines = _watch(g, args)
    assert [run(anext(lines)) for _ in range(2)] == [
        "added a.md (1 added, 0 kept, 0 retired)",
        "added b.md (1 added, 0 kept, 0 retired)",
    ]
    (tmp_path / "a.md").write_text("Alice works at Globex.", encoding="utf-8")
    assert run(asyncio.wait_for(anext(lines), 10)) == "updated a.md (1 added, 0 kept, 1 retired)"
    run(lines.aclose())


def test_watch_logs_a_failed_sync_and_keeps_going(tmp_path, caplog, monkeypatch):
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    g = fresh_graph("sync-watch-fail", extraction="regex")
    sync, calls = g.insert.sync, []

    async def flaky(sources, **options):
        calls.append(sources)
        if len(calls) == 1:
            raise RuntimeError("store hiccup")
        return await sync(sources, **options)

    monkeypatch.setattr(g.insert, "sync", flaky)
    lines = _watch(g, build_parser().parse_args(["sync", str(tmp_path), "--watch", "0.01"]))
    assert run(asyncio.wait_for(anext(lines), 10)) == "added a.md (1 added, 0 kept, 0 retired)"
    run(lines.aclose())
    assert "sync failed: RuntimeError: store hiccup" in caplog.messages


def test_watch_retires_a_file_deleted_while_another_failed(tmp_path, monkeypatch):
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (tmp_path / "b.md").write_text("Bob knows Carol.", encoding="utf-8")
    g = fresh_graph("sync-watch-gone", extraction="regex")
    text = g.insert._text

    async def flaky(body, **options):
        if "BOOM" in body:
            raise RuntimeError("provider 500")
        return await text(body, **options)

    monkeypatch.setattr(g.insert, "_text", flaky)
    lines = _watch(g, build_parser().parse_args(["sync", str(tmp_path), "--watch", "0.01", "--remove-missing"]))
    assert run(asyncio.wait_for(anext(lines), 10)) == "added a.md (1 added, 0 kept, 0 retired)"
    assert run(asyncio.wait_for(anext(lines), 10)) == "added b.md (1 added, 0 kept, 0 retired)"
    (tmp_path / "b.md").unlink()
    (tmp_path / "a.md").write_text("BOOM", encoding="utf-8")
    assert run(asyncio.wait_for(anext(lines), 10)) == "failed a.md"
    assert run(asyncio.wait_for(anext(lines), 10)).startswith("removed b.md")
    run(lines.aclose())


@pytest.mark.skipif(os.name == "nt" or os.geteuid() == 0, reason="needs POSIX permissions as a non-root user")
def test_watch_retires_a_file_deleted_while_its_directory_was_locked(tmp_path, monkeypatch):
    locked = tmp_path / "locked"
    locked.mkdir()
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (locked / "c.md").write_text("Bob knows Carol.", encoding="utf-8")
    g = fresh_graph("sync-watch-locked", extraction="regex")
    sync, calls = g.insert.sync, []

    async def unlock(sources, **options):
        calls.append(sources)
        if len(calls) == 2:
            locked.chmod(0o755)
            (locked / "c.md").unlink()
        return await sync(sources, **options)

    monkeypatch.setattr(g.insert, "sync", unlock)
    lines = _watch(g, build_parser().parse_args(["sync", str(tmp_path), "--watch", "0.01", "--remove-missing"]))
    assert run(asyncio.wait_for(anext(lines), 10)) == "added a.md (1 added, 0 kept, 0 retired)"
    assert run(asyncio.wait_for(anext(lines), 10)) == "added locked/c.md (1 added, 0 kept, 0 retired)"
    locked.chmod(0)
    try:
        assert run(asyncio.wait_for(anext(lines), 5)).startswith("removed locked/c.md")
    finally:
        locked.chmod(0o755)
        run(lines.aclose())
