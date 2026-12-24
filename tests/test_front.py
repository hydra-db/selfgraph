import asyncio
import json
import shlex
import sys

import pytest

from selfgraph import SelfGraph, SQLiteStore, _answer, _front
from selfgraph._answer import AGENTS
from selfgraph.cli import build_parser, main

SCHEMA = {
    "entities": [{"name": "Person"}, {"name": "Team"}],
    "relations": [
        {"type": "LEADS", "from": {"types": ["Person"]}, "to": {"types": ["Team"], "max_count": 1}},
        {"type": "WORKS_IN", "from": {"types": ["Person"], "max_count": 2}, "to": {"types": ["Team"]}},
        {"type": "REPORTS_TO", "from": {"types": ["Person"]}, "to": {"types": ["Person"]}},
    ],
}
FACTS = {
    "old": [
        ("person:ann-lee", "LEADS", "team:core", "2024-01-10"),
        ("person:ann-lee", "REPORTS_TO", "person:bo-ray", "2024-02-01"),
    ],
    "new": [("person:bo-ray", "LEADS", "team:core", "2025-03-01")],
}


@pytest.fixture
def cli(tmp_path, monkeypatch, capsys):
    """Run the CLI on a small graph with one open conflict, as an agent in a pipe or a person at a terminal.

    @param tmp_path (Path): folder for the store.
    @param monkeypatch (pytest.MonkeyPatch): patches the terminal.
    @param capsys (pytest.CaptureFixture): reads what was printed.
    @return (Callable): takes the arguments, tty, and typed, and gives the exit code, stdout, and stderr.
    """
    db = str(tmp_path / "graph.sqlite")
    names = {"person:ann-lee": "Ann Lee", "person:bo-ray": "Bo Ray", "team:core": "Core", "team:data": "Data"}
    monkeypatch.chdir(tmp_path)
    for name in (*AGENTS, "SELFGRAPH_OUTPUT", "NO_COLOR", "FORCE_COLOR"):
        monkeypatch.delenv(name, raising=False)
    for name, value in {"STORE": "sqlite", "URI": db, "MOTION": "off"}.items():
        monkeypatch.setenv(f"SELFGRAPH_{name}", value)
    monkeypatch.setenv("TERM", "xterm-256color")
    monkeypatch.setenv("COLUMNS", "120")

    async def seed():
        keys = ("from_entity", "type", "to_entity", "event_time")
        async with SelfGraph(store=SQLiteStore(db), schema=SCHEMA) as graph:
            entities = [{"id": id, "type": id.split(":")[0].title(), "name": name} for id, name in names.items()]
            await graph.insert.facts({"entities": entities}, source_id="names")
            for source, rows in FACTS.items():
                facts = {"relations": [dict(zip(keys, row, strict=True)) for row in rows]}
                await graph.insert.facts(facts, source_id=source)

    asyncio.run(seed())

    def go(*argv, tty=False, typed=None):
        monkeypatch.setattr(sys.stdout, "isatty", lambda: tty, raising=False)
        monkeypatch.setattr(sys.stderr, "isatty", lambda: tty, raising=False)
        monkeypatch.setattr(sys.stdin, "isatty", lambda: typed is not None, raising=False)
        monkeypatch.setattr("builtins.input", lambda _="": typed)
        capsys.readouterr()
        code = main(list(argv))
        return code, *capsys.readouterr()

    return go


@pytest.fixture
def ok(cli):
    """Run a command that has to work, and give its one JSON object.

    @param cli (Callable): runs the CLI.
    @return (Callable): takes the arguments or a printed command.
    """

    def go(*argv):
        code, out, err = cli(*(shlex.split(argv[0])[1:] if argv and argv[0].startswith("selfgraph") else argv))
        assert (code, err, out.count("\n")) == (0, "", 1), err or out
        return json.loads(out)

    return go


@pytest.fixture
def bad(cli):
    """Run a command that has to fail, and give its error with nothing on stdout.

    @param cli (Callable): runs the CLI.
    @return (Callable): takes the arguments and the exit code.
    """

    def go(*argv, code=2):
        found, out, err = cli(*argv)
        assert (found, out) == (code, ""), err
        return json.loads(err)["error"]

    return go


def claims(ok):
    """The ids of the two claims that disagree, newest first."""
    return [c["id"] for c in ok("conflicts")["data"][0]["claims"]]


def test_no_command_says_what_is_here(ok):
    r = ok()
    assert (r["data"]["entities"], r["data"]["facts"], r["data"]["conflicts"]) == (4, 3, 1)
    assert [n["run"] for n in r["next"]] == ["selfgraph conflicts", "selfgraph retrieve QUESTION --json"]


def test_a_person_sees_the_history_and_an_agent_at_a_terminal_gets_json(cli, monkeypatch):
    code, out, _ = cli(tty=True)
    assert code == 0 and "3 facts" in out and "\x1b[38;5;166m1 conflict open\x1b[0m" in out and "\x1b[?25l" not in out
    monkeypatch.setenv("CLAUDECODE", "1")
    assert json.loads(cli(tty=True)[1])["ok"]


def test_the_history_moves_only_for_a_person_and_shows_the_cursor_again(cli, monkeypatch):
    monkeypatch.delenv("SELFGRAPH_MOTION")
    monkeypatch.delenv("CI", raising=False)
    monkeypatch.setattr(_answer, "_SECONDS", 0)
    out = cli(tty=True)[1]
    assert out.count("\r") > 20 and out.index("\x1b[?25l") < out.index("\x1b[?25h")
    monkeypatch.setenv("CI", "true")
    assert "\r" not in cli(tty=True)[1]


def test_retrieve_ranks_facts_with_their_sources_and_more_gets_the_rest(ok):
    r = ok("retrieve", "who leads Core", "--limit", "1")
    row = r["data"]["facts"][0]
    assert row["source"] in ("old", "new") and row["conflict"] and "LEADS Core" in row["fact"]
    assert r["more"]["shown"] == 1 and len(ok(r["more"]["run"])["data"]["facts"]) > 1
    assert r["next"][0]["run"] == "selfgraph conflicts --about team:core"
    assert ok("retrieve", "zzz", "--json")["data"]["facts"] == []


def test_retrieve_in_a_pipe_keeps_the_whole_result(cli, ok):
    whole = json.loads(cli("retrieve", "who leads Core")[1])
    assert "context_records" in whole and "ok" not in whole
    assert ok("retrieve", "who leads Core", "--json", "--numbered")["data"]["evidence"]
    code, _, err = cli("retrieve", "who leads Core", "--limit", "2", "--numbered")
    assert code == 2 and "--limit is for ranked facts" in err


def test_settle_previews_then_retires_and_is_safe_to_repeat(ok, bad):
    new, old = claims(ok)
    assert not ok("settle", new, "--dry-run")["data"]["changed"]
    e = bad("settle", new)
    assert e["code"] == "needs_confirmation" and "fix" not in e and len(e["preview"]["lines"]) == 2
    assert ok(e["confirm"])["data"]["conflicts_left"] == 0
    assert not ok("settle", new, "--yes")["data"]["changed"]
    held = {f["id"]: f for f in ok("show", "Core", "--history")["data"]["facts"]}
    assert held[old]["until"] == "2025-03-01" and "until" not in held[new]
    assert bad("settle", old)["code"] == "relation_invalidated"


def test_keeping_the_older_claim_needs_a_decision(ok, bad):
    new, old = claims(ok)
    e = bad("settle", old, "--yes", "--source", "x")
    assert e["code"] == "newer_claim" and "--delete-newer" in e["fix"] and "--dry-run" in e["fix"]
    assert ok(ok(e["fix"])["next"][0]["run"])["data"]["conflicts_left"] == 0
    assert bad("settle", new, code=1)["code"] == "not_found"


def test_a_person_is_asked_before_a_delete(cli, ok):
    new, old = claims(ok)
    for typed, code in (("n", 1), ("", 1)):
        found, out, err = cli("settle", new, tty=True, typed=typed)
        assert found == code and "retire" in out and "nothing changed" in err
    assert cli("relation", "delete", old, tty=True, typed="n")[0] == 1
    assert ok()["data"]["facts"] == 3
    assert "0 conflicts left" in cli("settle", new, tty=True, typed="y")[1]


def test_a_released_delete_in_a_pipe_runs_as_before_and_json_needs_yes(cli, ok, bad):
    new, old = claims(ok)
    dry = ok("entity", "delete", "team:core", "--dry-run")
    assert "Core and the 2 facts on it" in dry["data"]["would"][0]
    e = bad("relation", "delete", old, "--json")
    assert e["code"] == "needs_confirmation" and ok()["data"]["facts"] == 3
    assert ok(e["confirm"])["ok"] and ok()["data"]["facts"] == 2
    assert cli("relation", "delete", new)[0] == 0 and ok()["data"]["facts"] == 1
    assert bad("source", "erase", "old", "--json")["preview"]["plan"]["dry_run"]
    assert bad("relation", "delete", "relation:none", "--dry-run", code=1)["code"] == "not_found"


def test_add_says_what_it_would_do_then_writes_once(ok):
    fact = ("add", "Ann Lee", "LEADS", "Data", "--source", "note")
    assert ok(*fact, "--dry-run")["data"]["would"] == "create" and ok()["data"]["facts"] == 3
    assert ok(*fact, "--quote", "Ann leads Data.")["data"]["source"] == "note"
    assert not ok(*fact, "--quote", "Ann leads Data.")["data"]["changed"]
    rival = ("add", "Bo Ray", "LEADS", "Data", "--source", "later", "--since", "2030-01-01")
    dry = ok(*rival, "--dry-run")
    assert dry["data"]["disagrees_with"][0]["fact"] == "Ann Lee LEADS Data"
    r = ok(*rival)
    assert r["data"]["conflict"] and r["next"][0]["run"] == "selfgraph conflicts --about team:data"


def test_supersede_retires_what_a_new_fact_replaces(ok):
    ok("settle", claims(ok)[0], "--yes")
    dry = ok("add", "Ann Lee", "LEADS", "Core", "--source", "x", "--since", "2030-01-01", "--dry-run")
    assert "conflict" not in ok(dry["next"][1]["run"])["data"] and ok()["data"]["conflicts"] == 0


def test_a_type_the_schema_lacks_is_not_written(ok, bad):
    e = bad("add", "Ann Lee", "LEAD", "Data", "--source", "x")
    assert e["code"] == "unknown_type" and "LEADS" in e["choices"]
    e = bad("add", "Ann Lee", "WORKS", "Data", "--source", "x")
    assert "WORKS_IN" in e["fix"] and not ok(e["fix"])["data"]["changed"]
    e = bad("add", "Ann Lee", "ZZZ", "Data", "--source", "x")
    assert ok(ok(e["fix"])["next"][0]["run"])["data"]["changed"]


def test_part_of_a_name_offers_the_whole_one(ok, bad, cli):
    e = bad("show", "Ann", code=1)
    assert e["choices"] == [{"id": "person:ann-lee", "name": "Ann Lee"}] and ok(e["fix"])["data"]["name"] == "Ann Lee"
    assert cli("show", "Ann", tty=True)[2] == (
        "nothing here is called 'Ann'\n  choose from Ann Lee\n\n  selfgraph show person:ann-lee\n"
    )


@pytest.mark.parametrize(
    "argv",
    [
        ["retreive", "Core"],
        ["relation", "list", "--typ", "LEADS"],
        ["relation"],
        ["relation", "lst"],
        ["show"],
        ["show", "Core", "--limit", "0"],
    ],
)
def test_a_fix_runs_as_printed(ok, bad, argv):
    ok(bad(*argv, "--json")["fix"])


def test_a_fix_never_deletes(bad, ok):
    assert "--dry-run" in bad("drop-namespce", "--yes", "--json")["fix"]
    e = bad("drop-namespace", "--json")
    assert "fix" not in e and e["confirm"].endswith("--yes --json") and ok()["data"]["facts"] == 3


def test_a_released_command_changes_its_form_only_when_asked(cli, ok, bad):
    plain = cli("relation", "list")
    assert plain[0] == 0 and "ok" not in json.loads(plain[1])
    assert cli("relation", "list", "--typ", "LEADS")[2].startswith("error[invalid_argument]")
    page = ok("relation", "list", "--limit", "1", "--fields", "id,type")
    assert set(page["data"]["items"][0]) == {"id", "type"}
    assert ok(page["more"]["run"])["data"]["items"][0]["id"] != page["data"]["items"][0]["id"]
    assert "type" in bad("relation", "list", "--fields", "nope")["choices"]
    assert ok("entity", "list", "--type", "Nobody", "--json")["data"]["items"] == []


def test_the_next_command_reaches_the_same_graph_and_shows_no_secret(ok, tmp_path, monkeypatch):
    monkeypatch.delenv("SELFGRAPH_URI")
    db = str(tmp_path / "graph.sqlite")
    r = ok("--uri", db, "--llm-api-key", "sk-hidden", "relation", "list", "--limit", "1", "--json")
    assert "sk-hidden" not in r["more"]["run"] and ok(r["more"]["run"])["ok"]
    follow = ok("status", "--uri", db)["next"][0]["run"]
    assert db in follow and ok(follow)["data"]


def test_text_drops_control_characters_a_name_holds(cli, ok):
    cli("entity", "create", "--name", "Eve\x1b[31m\x01Red", "--type", "Person")
    assert "\x1b[31m" not in cli("show", "person:eve-31m-red", "--text")[1]


def test_help_covers_every_command(ok, bad, cli):
    rows = ok("help", "--all")["data"]["commands"]
    listed = {word for tops in _front.GROUPS.values() for word in tops.split()} | set(_front.FRONT) | {"help"}
    assert len(rows) > 65 and {r["command"].split()[0] for r in rows} == listed
    assert all(r["summary"] for r in rows)
    known = _front.every(build_parser())
    assert known.keys() >= _front.ASKS | _front.CONFIRMS
    for path in _front.ASKS | _front.CONFIRMS:
        flags = {o for a in known[path][0]._actions for o in a.option_strings}
        assert _front.effect(path) == "destructive" and {"--yes", "--dry-run"} <= flags
    assert {r["name"] for r in ok("help", "settle")["data"]["args"]} >= {"CLAIM", "--yes", "--dry-run"}
    assert ok("help", "settings")["data"]["settings"][0]["env"] == "SELFGRAPH_STORE"
    assert bad("help", "nope")["code"] == "unknown_command"
    with pytest.raises(SystemExit):
        cli("--help", tty=True)


def test_quiet_prints_ids(cli, ok):
    assert cli("conflicts", "-q", "--text")[1].split()[0] == "team:core"
