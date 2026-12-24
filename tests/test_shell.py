import asyncio
import json
import os
import re
import sys

import pytest

from selfgraph import SelfGraph, SQLiteStore, _shell
from selfgraph._answer import AGENTS
from selfgraph._look import LIGHT, SHELL, Canvas, cells, clip, wrap
from selfgraph.cli import main

SCHEMA = {
    "entities": [{"name": "Person"}, {"name": "Team"}],
    "relations": [{"type": "LEADS", "from": {"types": ["Person"]}, "to": {"types": ["Team"], "max_count": 1}}],
}


@pytest.fixture
def run(tmp_path, monkeypatch, capsys):
    """Run a command on a small seeded graph, as on a terminal of a width or piped.

    @param tmp_path (Path): folder for the store.
    @param monkeypatch (pytest.MonkeyPatch): patches the terminal.
    @param capsys (pytest.CaptureFixture): reads what was printed.
    @return (Callable): takes the arguments, and columns, tty, and typed, and gives the printed text.
    """
    db = str(tmp_path / "graph.sqlite")
    (tmp_path / "schema.json").write_text(json.dumps(SCHEMA))
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("SELFGRAPH_OUTPUT", raising=False)
    monkeypatch.setenv("TERM", "xterm-256color")
    for name in AGENTS:
        monkeypatch.delenv(name, raising=False)

    async def seed():
        facts = {
            "entities": [{"type": "Person", "name": n} for n in ("Ann", "Bo")] + [{"type": "Team", "name": "Core"}],
            "relations": [
                {"from_entity": "person:ann", "type": "LEADS", "to_entity": "team:core", "event_time": "2024-01-10"},
                {"from_entity": "person:ann", "type": "KNOWS", "to_entity": "person:bo", "event_time": "2024-02-10"},
            ],
        }
        async with SelfGraph(store=SQLiteStore(db), schema=SCHEMA) as graph:
            await graph.insert.text("Ann leads Core.", source_id="note:old", facts=facts)

    asyncio.run(seed())

    def go(*argv, columns=100, tty=True, typed=None):
        monkeypatch.setenv("COLUMNS", str(columns))
        monkeypatch.setattr(sys.stdout, "isatty", lambda: tty, raising=False)
        monkeypatch.setattr(sys.stdin, "isatty", lambda: typed is not None, raising=False)
        monkeypatch.setattr("builtins.input", lambda _="": typed)
        capsys.readouterr()
        code = main(["--store", "sqlite", "--uri", db, "--schema", "schema.json", *argv])
        out = capsys.readouterr().out
        assert code == 0, out
        return out

    return go


COMMANDS = {
    "path": (["path", "team:core", "person:bo"], "2 stops"),
    "neighbors": (["neighbors", "person:ann"], "leads"),
    "readiness": (["readiness"], "no two facts disagree"),
    "retrieve": (["retrieve", "who leads core", "--full"], "“Ann leads Core.”"),
    "list": (["relation", "list", "--type", "LEADS"], "├ Ann"),
}


@pytest.mark.parametrize("name", COMMANDS)
def test_a_terminal_gets_a_drawing_that_fits_it(run, name):
    argv, said = COMMANDS[name]
    for columns in (72, 100, 200):
        out = re.sub(r"\x1b\[[\d;]*m", "", run(*argv, columns=columns))
        assert said in out and "selfgraph tui" in out
        assert max(map(cells, out.split("\n"))) < columns


@pytest.mark.parametrize("name", COMMANDS)
def test_a_pipe_a_named_output_and_a_narrow_terminal_get_what_they_always_got(run, monkeypatch, name):
    argv, _ = COMMANDS[name]
    piped = run(*argv, tty=False)
    json.loads(piped)
    assert run("--output", "json", *argv) == piped
    text = run("--output", "text", *argv)
    assert "selfgraph tui" not in text
    assert run(*argv, columns=60) == text
    monkeypatch.setenv("TERM", "dumb")
    assert run(*argv) == re.sub(r"\x1b\[[\d;]*m", "", text)


def test_a_drawing_without_color_holds_no_escapes(run):
    assert "\x1b" in run("--color", "always", *COMMANDS["path"][0])
    assert "\x1b" not in run("--color", "never", *COMMANDS["path"][0])


def test_a_drawing_that_fails_prints_the_text(run, monkeypatch):
    text = run("--output", "text", *COMMANDS["path"][0])
    monkeypatch.setattr(_shell, "_path", lambda _: 1 / 0)
    assert run(*COMMANDS["path"][0]) == text


@pytest.mark.parametrize(("typed", "left"), [("", ["Bo"]), ("2", ["Ann"]), ("s", ["Ann", "Bo"]), (None, ["Ann", "Bo"])])
def test_an_upsert_that_disagrees_offers_to_settle_it(run, tmp_path, typed, left):
    fact = {"from_entity": "person:bo", "type": "LEADS", "to_entity": "team:core", "event_time": "2025-03-01"}
    (tmp_path / "new.json").write_text(json.dumps({"relations": [fact]}))
    out = run("upsert", "facts", "new.json", typed=typed)
    assert "1 fact created" in out and "1 conflict to settle" in out
    assert ("keeps Bo and retires Ann" in out) == (typed is not None)
    rows = json.loads(run("relation", "list", "--type", "LEADS", tty=False))["items"]
    assert sorted(r["from_entity"].removeprefix("person:").title() for r in rows) == left


def test_a_piped_upsert_never_asks(run, tmp_path):
    fact = {"from_entity": "person:bo", "type": "LEADS", "to_entity": "team:core", "event_time": "2025-03-01"}
    (tmp_path / "new.json").write_text(json.dumps({"relations": [fact]}))
    assert "keeps" not in run("upsert", "facts", "new.json", tty=False, typed="")
    assert len(json.loads(run("relation", "list", "--type", "LEADS", tty=False))["items"]) == 2


def test_install_and_sync_draw_what_they_wrote(run, tmp_path):
    out = run("install", "claude")
    assert "claude now remembers this project" in out
    assert out.count(".claude/skills/selfgraph") == 1 and "starts the memory server" in out
    assert "unchanged" in run("install", "claude")
    os.mkdir(tmp_path / "docs")
    (tmp_path / "docs" / "a.md").write_text("Ann works at Acme.")
    assert "1 source changed" in run("sync", "docs")
    assert "nothing changed" in run("sync", "docs")


def test_install_lines_the_drawing_cannot_show_are_printed_as_they_are():
    rows, rest = _shell.wrote(["claude: wrote .mcp.json", "claude: kept SKILL.md, edited"])
    assert (len(rows), rest) == (1, ["claude: kept SKILL.md, edited"])
    assert _shell.installed(["claude: kept SKILL.md, edited"], False) is None


def test_text_is_measured_in_terminal_cells():
    assert (cells("日本a"), cells("e\u0301")) == (5, 1)
    assert (clip("日本語です", 6), clip("short", 5), clip("longer", 5)) == ("日本…", "short", "long…")
    assert wrap("one two three four", 9, 2) == ["one two", "three fo…"]


def test_a_canvas_joins_lines_and_drops_what_is_outside_it():
    c = Canvas(5, 3, LIGHT)
    c.wire([(0, 1), (4, 1)])
    c.wire([(2, 0), (2, 2)])
    c.put(4, 0, "日")
    c.put(-1, 2, "ab")
    c.put(3, 9, "x")
    assert c.text() == "  ╷\n╶─┼─╴\nb ╵"


def test_every_palette_names_the_same_colors():
    assert LIGHT.keys() == SHELL.keys()
