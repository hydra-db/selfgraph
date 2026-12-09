import os
import re

import pytest
from helpers import mcp_session, run

from selfgraph import ValidationError


def test_mcp_sync_folder_syncs_a_folder_inside_the_working_directory(tmp_path, monkeypatch):
    root = tmp_path / "project"
    (root / "notes").mkdir(parents=True)
    (root / "notes" / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (root / "notes" / "b.txt").write_text("Bob knows Carol.", encoding="utf-8")
    (root / "notes" / "empty.md").write_text(" \n", encoding="utf-8")
    (root / "kept.md").write_text("Carol knows Dan.", encoding="utf-8")
    (tmp_path / "secret.md").write_text("Dan met Erin.", encoding="utf-8")
    os.symlink(root / "kept.md", root / "notes" / "inner.md")
    os.symlink(tmp_path / "secret.md", root / "notes" / "outer.md")
    monkeypatch.chdir(root)
    with mcp_session(prefix="mcp-sync") as srv:
        out = run(srv.sync_folder("notes"))
        assert [(s["source_id"], s["status"]) for s in out["sources"]] == [
            ("a.md", "added"),
            ("b.txt", "added"),
            ("inner.md", "added"),
        ]
        assert [(w["code"], w["source_id"], w["message"]) for w in out["warnings"][:1]] == [
            ("source_skipped", "outer.md", "outer.md was skipped: it leads outside the server's working directory"),
        ]
        out = run(srv.sync_folder("notes", globs=["*.md"], remove_missing=True))
        assert [(s["source_id"], s["status"]) for s in out["sources"]] == [
            ("a.md", "unchanged"),
            ("inner.md", "unchanged"),
        ]
        (root / "notes" / "b.txt").unlink()
        out = run(srv.sync_folder("notes", globs=["*.md"], remove_missing=True))
        assert [(s["source_id"], s["status"]) for s in out["sources"]] == [
            ("a.md", "unchanged"),
            ("b.txt", "removed"),
            ("inner.md", "unchanged"),
        ]
        assert out["sources"][1]["source_diff"]["retired"] and out["warnings"][-1]["code"] == "fact_retired_by_source"
        for outside in ("..", str(tmp_path), "notes/../.."):
            message = (
                f"sync_folder reads only directories inside the server's working directory; {outside!r} is outside it"
            )
            with pytest.raises(ValidationError, match=f"^{re.escape(message)}$"):
                run(srv.sync_folder(outside))
        with pytest.raises(ValidationError, match=r"^'nope' is not a directory$") as missing:
            run(srv.sync_folder("nope"))
        assert missing.value.field == "directory"
        monkeypatch.chdir(os.path.expanduser("~"))
        with pytest.raises(ValidationError, match="^sync_folder reads only .* the home or filesystem root here"):
            run(srv.sync_folder("."))


def test_mcp_sync_folder_sends_insert_ids_and_counts_unless_full_result(tmp_path, monkeypatch):
    (tmp_path / "notes").mkdir()
    (tmp_path / "notes" / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    with mcp_session(prefix="mcp-sync-ids") as srv:
        lean = run(srv.sync_folder("notes"))["sources"][0]["result"]
        assert lean["entities"] and all(isinstance(e, str) for e in lean["entities"])
        assert lean["counts"]["entities"] == len(lean["entities"]) and lean["truncated"] is False
        (tmp_path / "notes" / "a.md").write_text("Bob works at Acme.", encoding="utf-8")
        full = run(srv.sync_folder("notes", full_result=True))["sources"][0]["result"]
        assert full["entities"] and all(isinstance(e, dict) for e in full["entities"]) and "counts" not in full
