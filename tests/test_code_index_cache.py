from __future__ import annotations

import shutil

import pytest
from helpers import fresh_graph, run
from test_code_at_commit import commit, git, repository
from test_code_incremental import tree

from selfgraph import SelfGraph, SQLiteStore, ValidationError
from selfgraph._serde import L_CODE_INDEX
from selfgraph.code import _cache as cache_mod
from selfgraph.code import _index as index_mod

pytest.importorskip("tree_sitter_python")


def _spy(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    seen: list[str] = []
    real = index_mod.parse_file
    monkeypatch.setattr(index_mod, "parse_file", lambda s: (seen.append(s.source_id), real(s))[1])
    return seen


def _run_pair(tmp_path, name: str, files: dict[str, str], fn):
    repo, db_dir = tree(tmp_path / f"{name}_r", files), tmp_path / f"{name}_db"
    db_dir.mkdir()
    db = str(db_dir / "g.sqlite")
    g1 = SelfGraph(SQLiteStore(db), namespace="cb", schema={"entities": [{"name": "Note"}]})
    g2 = SelfGraph(SQLiteStore(db), namespace="cb")
    try:
        fn(repo, db_dir, g1, g2)
    finally:
        run(g2.close())
        run(g1.close())


def test_unchanged_code_index_graph_state_chunks_snapshot_and_external_writes(tmp_path, monkeypatch):
    src = {
        "a.py": "def h(x):\n    return x + 1\n",
        "b.py": "from a import h\n\ndef m():\n    return h(2)\n",
        "doc.txt": "x\n",
    }

    def body(repo, db_dir, g1, g2):
        parsed = _spy(monkeypatch)
        monkeypatch.setattr(cache_mod, "_CHUNK_CHARS", 16)
        first = run(g1.code.index(str(repo)))
        assert sorted(parsed) == ["a.py", "b.py"] and sorted(f.status for f in first.files) == ["added", "added"]
        assert {p.name for p in db_dir.iterdir()} <= {"g.sqlite", "g.sqlite-wal", "g.sqlite-shm"}
        root = run(g1.store.get_node(g1.namespace, L_CODE_INDEX, L_CODE_INDEX))
        assert root is not None and len(root["hash"]) == 64 and root["chunks"] >= 2
        assert len(run(g1.store.match_nodes(g1.namespace, L_CODE_INDEX))) == root["chunks"] + 1
        parsed.clear()
        with pytest.raises(ValidationError, match="code index exceeds 1 entities"):
            run(g1.code.index(str(repo), limits={"entities": 1}))
        cached = run(g1.code.index(str(repo)))
        assert parsed == [] and run(g2.code.index(str(repo))) == cached and parsed == []
        monkeypatch.setattr(cache_mod, "_CHUNK_CHARS", 32_768)
        for op in (lambda: run(g2.entities.create("n", "Note")), lambda: run(g2.sources.retire("a.py"))):
            parsed.clear()
            op()
            run(g1.code.index(str(repo)))
            assert sorted(parsed) == ["a.py", "b.py"]
        assert [r["id"] for r in run(g1.store.match_nodes(g1.namespace, L_CODE_INDEX))] == [L_CODE_INDEX]
        run(g1.store.delete_nodes(g1.namespace, L_CODE_INDEX, [L_CODE_INDEX]))
        parsed.clear()
        full = run(g1.code.index(str(repo)))
        assert sorted(parsed) == ["a.py", "b.py"] and cached == full and run(g1.entities.get("file:a.py")) is not None
        rows = run(g1.export_snapshot())
        assert all(getattr(r, "label", None) != L_CODE_INDEX for r in rows)
        assert run(g1.drop_namespace()).nodes == sum(r.kind == "node" for r in rows)
        assert run(g1.store.get_node(g1.namespace, L_CODE_INDEX, L_CODE_INDEX)) is None

    _run_pair(tmp_path, "base", src, body)


def test_concurrent_retirement_and_torn_chunk_read(tmp_path, monkeypatch):
    def body(repo, _, g1, g2):
        parsed, real_save = _spy(monkeypatch), index_mod.save_cache

        def reindex(**kw):
            parsed.clear()
            return run(g1.code.index(str(repo), **kw))

        async def retire_before_save(*args, **kwargs):
            monkeypatch.setattr(index_mod, "save_cache", real_save)
            await g2.sources.retire("a.py")
            return await real_save(*args, **kwargs)

        monkeypatch.setattr(index_mod, "save_cache", retire_before_save)
        reindex()
        assert run(g1.store.get_node(g1.namespace, L_CODE_INDEX, L_CODE_INDEX)) is None
        reindex()
        assert sorted(parsed) == ["a.py", "b.py"] and run(g1.entities.get("file:a.py")) is not None
        (repo / "a.py").write_text("def fa():\n    return 10\n", encoding="utf-8")
        (repo / "b.py").write_text("def fb():\n    return 20\n", encoding="utf-8")
        real_in_tx = g1._in_tx

        async def retire_between_writes(fn, *, bump: bool = True):
            res = await real_in_tx(fn, bump=bump)
            if bump:
                monkeypatch.setattr(g1, "_in_tx", real_in_tx)
                await g2.sources.retire("a.py")
            return res

        monkeypatch.setattr(g1, "_in_tx", retire_between_writes)
        reindex()
        reindex()
        assert sorted(parsed) == ["a.py", "b.py"] and run(g1.entities.get("file:a.py")) is not None
        monkeypatch.setattr(cache_mod, "_CHUNK_CHARS", 16)
        reindex(ignore=["b.py"], remove_missing=False)
        real_match = g1.store.match_nodes

        async def overwrite_chunks(ns, label, **kw):
            if label == L_CODE_INDEX:
                monkeypatch.setattr(g1.store, "match_nodes", real_match)
                await g2.code.index(str(repo), ignore=["a.py"], remove_missing=False)
                parsed.clear()
            return await real_match(ns, label, **kw)

        monkeypatch.setattr(g1.store, "match_nodes", overwrite_chunks)
        res = reindex(ignore=["b.py"], remove_missing=False)
        assert parsed == ["a.py"] and [f.path for f in res.files] == ["a.py"]

    _run_pair(tmp_path, "race", {"a.py": "def fa():\n    return 1\n", "b.py": "def fb():\n    return 2\n"}, body)


def test_file_config_ignore_remove_partial_taken_version_grammar_and_git_invalidation(tmp_path, monkeypatch):
    base = {"a.py": "def one():\n    return 1\n", "b.py": "def two():\n    return 2\n", "tsconfig.json": '{"a": 1}\n'}
    repo, g, parsed = tree(tmp_path / "repo", base), fresh_graph("cache-mutate"), _spy(monkeypatch)

    def idx(client=g, path=repo, **kw):
        parsed.clear()
        return run(client.code.index(str(path), **kw)), len(parsed)

    run(g.code.index(str(repo)))
    res, n = idx()
    assert (res.totals.files["unchanged"], n) == (2, 0)
    (repo / "a.py").write_text("def one():\n    return 10\n", encoding="utf-8")
    res, n = idx()
    assert n == 2 and {f.path: f.status for f in res.files} == {"a.py": "updated", "b.py": "unchanged"}
    assert idx()[1] == 0
    for path, content in (("tsconfig.json", '{"a": 2}\n'), (".gitignore", "*.log\n")):
        (repo / path).write_text(content, encoding="utf-8")
        assert idx()[1] == 2
    assert idx(ignore=["b.py"])[1] == 1 and parsed == ["a.py"] and idx(ignore=["b.py"])[1] == 0
    (repo / "c.py").write_text("def three():\n    return 3\n", encoding="utf-8")
    assert idx()[1] == 3
    (repo / "c.py").unlink()
    assert idx(remove_missing=False)[1] == 2
    rem, n = idx(remove_missing=True)
    assert n == 2 and {f.path: f.status for f in rem.files} == {
        "a.py": "unchanged",
        "b.py": "unchanged",
        "c.py": "removed",
    }
    assert idx(remove_missing=True)[1] == 0
    (repo / "note.py").write_text("def taken():\n    return 0\n", encoding="utf-8")
    assert idx()[1] == 3
    run(g.insert.facts({"entities": [{"type": "Note", "name": "N"}], "relations": []}, source_id="note.py"))
    t1, nt1 = idx()
    assert nt1 == 3 and idx() == (t1, 0) and ("note.py", "source_taken") in [(s.path, s.reason) for s in t1.skipped]
    (repo / "note.py").unlink()
    td, ntd = idx(remove_missing=True)
    assert ntd == 2 and idx(remove_missing=True) == (td, 0)
    assert ("note.py", "source_taken") in [(s.path, s.reason) for s in td.skipped]
    if index_mod.available("javascript"):
        (repo / "ctx.js").write_text("export function help() { return 1; }\n", encoding="utf-8")
        idx()
        p1, np1 = idx(languages=["python"])
        assert np1 > 0 and idx(languages=["python"]) == (p1, 0)
    monkeypatch.setattr(cache_mod, "sdk_version", lambda: "9.9.9")
    assert idx()[1] > 0
    real_g = cache_mod.grammar_versions

    def fake_grammars(c=index_mod.available):
        return [(k, "99.0.0" if k == "python" else v) for k, v in real_g(c)]

    monkeypatch.setattr(cache_mod, "grammar_versions", fake_grammars)
    assert idx()[1] > 0
    if shutil.which("git") is None:
        return
    git_dir = tmp_path / "git"
    git_dir.mkdir()
    gr, gg = repository(git_dir), fresh_graph("cache-git")
    commit(gr, {"a.py": "def v1():\n    pass\n"}, "v1")
    (gr / "a.py").write_text("def v2():\n    pass\n", encoding="utf-8")
    assert idx(gg, gr)[1] == 1 and idx(gg, gr)[1] == 0
    git(gr, "add", ".")
    git(gr, "commit", "-qm", "v2")
    sha = git(gr, "rev-parse", "HEAD")
    assert idx(gg, gr)[1] == 1 and parsed == ["a.py"] and idx(gg, gr)[1] == 0
    monkeypatch.chdir(gr)
    nb = run(gg.neighbors("file:a.py", direction="out", at_commit=sha)).neighbors
    assert [n.entity.id for n in nb] == ["function:a.py:v2"]
