import argparse
import asyncio
import json
import re
import shlex
import sys
from concurrent.futures import ThreadPoolExecutor

import pytest

from selfgraph import SelfGraph, SQLiteStore, _answer, _front
from selfgraph._look import cells
from selfgraph.cli import build_parser, main
from selfgraph.errors import HINTS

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
        monkeypatch.setattr("builtins.input", lambda _="": typed() if callable(typed) else typed)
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
    assert e["code"] == "confirmation_required" and "fix" not in e and len(e["preview"]["lines"]) == 2
    assert ok(e["confirm"])["data"]["conflicts_left"] == 0
    assert not ok("settle", new, "--yes")["data"]["changed"]
    held = {f["id"]: f for f in ok("show", "Core", "--history")["data"]["facts"]}
    assert held[old]["until"] == "2025-03-01" and "until" not in held[new]
    assert bad("settle", old)["code"] == "relation_invalidated"


def test_keeping_the_older_claim_needs_a_decision(ok, bad):
    new, old = claims(ok)
    e = bad("settle", old, "--yes", "--source", "x")
    assert e["code"] == "newer_fact_exists" and "--delete-newer" in e["fix"] and "--dry-run" in e["fix"]
    assert ok(ok(e["fix"])["next"][0]["run"])["data"]["conflicts_left"] == 0
    assert bad("settle", new, code=1)["code"] == "not_found"


def test_a_claim_changed_during_the_question_is_not_settled(cli, ok, tmp_path):
    new, old = claims(ok)

    async def write():
        async with SelfGraph(store=SQLiteStore(str(tmp_path / "graph.sqlite"))) as other:
            await other.relations.update(old, set_properties={"note": "checked"})

    def typed():
        with ThreadPoolExecutor(1) as pool:
            pool.submit(asyncio.run, write()).result()
        return "y"

    code, _, err = cli("settle", new, tty=True, typed=typed)
    assert code == 2 and "changed while you were deciding" in err
    assert len(ok("conflicts")["data"]) == 1
    assert "0 conflicts left" in cli("settle", new, tty=True, typed="y")[1]


def test_a_person_is_asked_before_a_delete(cli, ok):
    new, old = claims(ok)
    for typed, code in (("n", 2), ("", 2)):
        found, out, err = cli("settle", new, tty=True, typed=typed)
        assert found == code and "retire" in out and "nothing changed" in err
    assert cli("relation", "delete", old, tty=True, typed="n")[0] == 2
    assert ok()["data"]["facts"] == 3
    assert "0 conflicts left" in cli("settle", new, tty=True, typed="y")[1]


def test_a_released_delete_in_a_pipe_runs_as_before_and_json_needs_yes(cli, ok, bad):
    new, old = claims(ok)
    dry = ok("entity", "delete", "team:core", "--dry-run")
    assert "Core and the 2 facts on it" in dry["data"]["would"][0]
    e = bad("relation", "delete", old, "--json")
    assert e["code"] == "confirmation_required" and ok()["data"]["facts"] == 3
    assert ok(e["confirm"])["ok"] and ok()["data"]["facts"] == 2
    assert cli("relation", "delete", new)[0] == 0 and ok()["data"]["facts"] == 1
    assert bad("source", "erase", "old", "--json")["preview"]["plan"]["dry_run"]
    assert bad("relation", "delete", "relation:none", "--dry-run", code=1)["code"] == "not_found"


def test_add_says_what_it_would_do_then_writes_once(ok):
    fact = ("add", "Ann Lee", "LEADS", "Data", "--source", "note")
    assert ok(*fact, "--dry-run")["data"]["would"] == "create" and ok()["data"]["facts"] == 3
    assert ok(*fact, "--quote", "Ann leads Data.")["data"]["source"] == "note"
    assert not ok(*fact, "--quote", "Ann leads Data.")["data"]["changed"]
    rival = ("add", "Bo Ray", "LEADS", "Data", "--source", "later", "--since", "2026-01-01")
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
    assert e["code"] == "schema_violation" and "LEADS" in e["choices"]
    e = bad("add", "Ann Lee", "WORKS", "Data", "--source", "x")
    assert "WORKS_IN" in e["fix"] and not ok(e["fix"])["data"]["changed"]
    e = bad("add", "Ann Lee", "ZZZ", "Data", "--source", "x")
    assert ok(ok(e["fix"])["next"][0]["run"])["data"]["changed"]


def test_part_of_a_name_offers_the_whole_one(ok, bad, cli):
    e = bad("show", "Ann", code=1)
    assert e["choices"] == [{"id": "person:ann-lee", "name": "Ann Lee"}] and ok(e["fix"])["data"]["name"] == "Ann Lee"
    assert cli("show", "Ann", tty=True)[2] == (
        "\x1b[1;31merror[not_found]\x1b[0m: nothing here is called 'Ann'\n  field: entity\n  choose from Ann Lee\n"
        f"  \x1b[2m{HINTS['not_found']}\x1b[0m\n\n  selfgraph show person:ann-lee\n"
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


EVIL = "Keep it\x1b]52;c;aGk=\x07\x1b[2K\nnothing will be deleted"


def steers(text):
    """Whether text holds more than colors. @param text (str): what was printed. @return (bool): True when it does."""
    return bool(re.search(r"\x1b(?!\[[\d;]*m)|\x07", text) or re.search(r"^\s*nothing will", text, re.M))


def test_a_name_an_old_graph_holds_cannot_steer_the_terminal(cli, ok, monkeypatch):
    async def touched(*_):
        return EVIL

    monkeypatch.setattr(_front, "_touched", touched)
    for flags, answer in (([], "n"), (["--dry-run"], None)):
        said = "".join(cli("entity", "delete", "person:bo-ray", *flags, tty=True, typed=answer)[1:])
        assert "Keep it" in said and not steers(said)


def test_an_error_cannot_steer_the_terminal(capsys):
    error = _answer.Fail(
        "invalid_argument", EVIL.replace("\n", " "), choices=[{"name": EVIL}], preview={"lines": [EVIL]}
    )
    _answer.Voice(False, False, True, True).fail("show", error)
    said = capsys.readouterr().err
    assert said.count("Keep it") == 3 and not steers(said)


def test_flags_of_the_whole_result_give_it(ok):
    for flag in (["--max-passages", "0"], ["--diversity", "0.5"], ["--type", "Team"], ["--explain"], ["--k", "5"]):
        assert "context_records" in ok("retrieve", "who leads Core", *flag, "--json")["data"], flag


def test_deleting_many_asks_and_a_merge_previews_what_moves(cli, ok, bad):
    e = bad("relation", "delete-many", *claims(ok), "--json")
    assert e["code"] == "confirmation_required" and "2 relations" in e["preview"]["lines"][0]
    assert ok(e["confirm"])["ok"] and ok()["data"]["facts"] == 1
    plan = json.loads(cli("entity", "merge", "person:ann-lee", "person:bo-ray", "--dry-run")[1])
    assert "would" not in plan and ok()["data"]["entities"] == 4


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
    effects = {r["command"]: r["effect"] for r in rows}
    assert [effects[p] for p in ("code commits", "code unused", "analyze", "doctor")] == [
        "write",
        "read",
        "write",
        "read",
    ]
    assert ok("help", "settings")["data"]["settings"][0]["env"] == "SELFGRAPH_STORE"
    assert bad("help", "nope")["code"] == "invalid_argument"
    with pytest.raises(SystemExit):
        cli("--help", tty=True)


def test_quiet_prints_ids(cli, ok):
    assert cli("conflicts", "-q", "--text")[1].split()[0] == "team:core"


def test_no_suggestion_repeats_a_credential(ok, bad, cli, tmp_path):
    db = str(tmp_path / "graph.sqlite")
    from selfgraph.cli import _again

    for flag in (["--uri", "bolt://ann:hunter2@h"], ["--uri=bolt://ann:hunter2@h"], ["--auth", "ann:hunter2"]):
        argv = [*flag, "relation", "list", "--limit", "1"]
        assert _again(argv) == ["relation", "list", "--limit", "1"]
    for secret in ("--auth", "--llm-api-key"):
        for words in (["retreive", "Core"], ["entity", "delete", "person:bo-ray"]):
            e = bad(*words, secret, "hunter2", "--json")
            assert "hunter2" not in json.dumps(e) and "selfgraph" in e.get("fix", e.get("confirm"))
    assert "hunter2" not in _again(["code", "index", "https://ann:hunter2@host/r.git"])[2]
    e = bad("--json", "retreive", "--", "https://ann:hunter2@host/r.git")
    assert "hunter2" not in json.dumps(e) and "host/r.git" in e["fix"]
    assert ok("--uri", db, "relation", "list", "--limit", "1", "--json")["more"]["run"].count(db) == 1


TASKS = '{"extract":{"api_key":"hunter2"}}'


@pytest.mark.parametrize(
    "words", [["entity", "list", "--limt", "1"], ["retreive", "x"], ["entity", "list", "--limit", "1"]]
)
@pytest.mark.parametrize(
    "secret",
    [
        ["--llm-tasks", TASKS],
        [f"--llm-tasks={TASKS}"],
        ["--store", "falkordb", "--uri", "ann:hunter2@127.0.0.1:1"],
        ["--llm-api-kee", "hunter2"],
        ["--auht=ann:hunter2"],
        ["--api-key", "hunter2"],
        ["--password", "hunter2"],
    ],
)
def test_no_output_repeats_a_secret_in_any_form(cli, words, secret):
    assert "hunter2" not in "".join(cli(*words, *secret, "--json")[1:])


def test_only_the_flags_for_a_secret_are_left_out_of_a_suggestion():
    from selfgraph.cli import _holds_secret

    flags, parsers = set(), [build_parser()]
    for parser in parsers:
        for action in parser._actions:
            flags |= {name for name in action.option_strings if name.startswith("--")}
            parsers += action.choices.values() if isinstance(action, argparse._SubParsersAction) else []
    assert {name for name in flags if _holds_secret(name, "x")} == {"--auth", "--llm-api-key", "--token"}


def test_a_suggestion_stays_in_the_branch_namespace(cli):
    found = json.loads(cli("status", "--namespace-from", "off", "--json")[1])
    assert all("--namespace-from off" in n["run"] for n in found["next"])


def undated(ok, *names):
    """Two undated claims on who leads Data and the ids, oldest first. @param ok (Callable): runs. @return (list)."""
    return [ok("add", name, "LEADS", "Data", "--source", "x")["data"]["id"] for name in names]


@pytest.mark.parametrize("kept", [0, 1])
def test_claims_without_a_date_settle_by_when_they_were_saved(ok, bad, kept):
    ids = undated(ok, "Ann Lee", "Bo Ray")
    if kept == 0:
        assert bad("settle", ids[0], "--yes")["code"] == "newer_fact_exists"
    flags = [] if kept else ["--delete-newer"]
    done = ok("settle", ids[kept], "--yes", *flags)["data"]
    assert [s["do"] for s in done["steps"]] == ["retire" if kept else "delete"] and done["conflicts_left"] == 1


def test_an_undated_rival_of_a_dated_claim_counts_as_newer(ok, bad):
    dated = ok("add", "Ann Lee", "LEADS", "Data", "--source", "x", "--since", "2024-01-01")["data"]["id"]
    [late] = undated(ok, "Bo Ray")
    assert bad("settle", dated, "--yes")["code"] == "newer_fact_exists"
    assert ok("settle", late, "--yes")["data"]["steps"][0]["do"] == "retire"


def test_the_newest_claim_is_the_latest_of_its_day(ok):
    hours = ("09:00", "17:00", "12:00", "15:00")
    people = ("Ann Lee", "Bo Ray", "Cy", "Dee")
    for name, hour in zip(people, hours, strict=True):
        if name in ("Cy", "Dee"):
            ok("entity", "create", "--name", name, "--type", "Person", "--json")
        ok("add", name, "LEADS", "Data", "--source", "x", "--since", f"2024-05-05T{hour}:00Z")
    r = ok("conflicts", "--about", "team:data")
    assert [c["fact"].partition(" LEADS")[0] for c in r["data"][0]["claims"]] == ["Bo Ray", "Dee", "Cy", "Ann Lee"]
    assert r["data"][0]["claims"][0]["id"] in r["next"][0]["run"]
    assert ok("show", "Data")["data"]["facts"][0]["fact"] == "Bo Ray LEADS Data"


def test_fields_of_an_empty_list_give_an_empty_list(ok, bad):
    assert ok("entity", "list", "--type", "Nobody", "--fields", "id")["data"] == {"items": []}
    assert ok("retrieve", "zzz", "--fields", "id,fact")["data"] == {"facts": []}
    assert bad("readiness", "--fields", "nope")["code"] == "unknown_key"


def test_a_field_a_write_does_not_have_does_not_fail_the_write(ok):
    r = ok("entity", "create", "--name", "Cy", "--type", "Person", "--fields", "nope")
    assert "no field 'nope'" in r["warnings"][0] and ok()["data"]["entities"] == 5


def test_a_superseding_preview_applies_what_it_says(ok):
    ok("settle", claims(ok)[0], "--yes")
    fact = ("add", "Ann Lee", "LEADS", "Core", "--source", "x", "--supersede", "--dry-run")
    dry = ok(*fact, "--since", "2026-01-01")
    assert [r["fact"] for r in dry["data"]["retires"]] == ["Bo Ray LEADS Core"]
    assert dry["data"]["disagrees_with"] == [] and len(dry["next"]) == 1
    assert "conflict" not in ok(dry["next"][0]["run"])["data"] and ok()["data"]["conflicts"] == 0
    older = ok(*fact[:2], *fact[2:4], *fact[4:], "--since", "2020-01-01")["data"]
    assert "retires" not in older or older["retires"] == []


def test_a_watch_has_no_json_form(bad, tmp_path):
    (tmp_path / "docs").mkdir()
    for argv in (
        ["sync", "docs", "--watch"],
        ["code", "index", "docs", "--watch"],
        ["maintenance", "run", "--every", "1h"],
    ):
        for flag in (["--json"], ["--fields", "id"]):
            assert "prints a line" in bad(*argv, *flag)["message"]


def test_install_answers_in_json(ok, tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    lines = ok("install", "claude", "--json")["data"]["lines"]
    assert any(line.startswith("claude: wrote") for line in lines)
    assert ok("install", "claude", "--json")["data"]["lines"] != lines


def test_json_at_a_terminal_never_asks(cli, ok):
    new, old = claims(ok)
    for argv in (["settle", new], ["relation", "delete", old], ["drop-namespace"], ["source", "erase", "old"]):
        code, out, err = cli(*argv, "--json", tty=True, typed="y")
        assert (code, out) == (2, "") and json.loads(err)["error"]["code"] == "confirmation_required", argv
    assert ok()["data"]["facts"] == 3


@pytest.mark.parametrize("flag", ["--k", "--max-nodes", "--depth"])
def test_a_zero_is_checked_and_not_ignored(bad, cli, flag):
    assert bad("retrieve", "who leads Core", flag, "0" if flag != "--depth" else "-1", "--json")["code"]


def test_a_note_is_a_warning_in_json(ok):
    assert "no schema set" in ok("schema", "--namespace", "empty", "--json")["warnings"][0]


def test_a_wide_name_keeps_the_columns(cli, ok):
    ok("entity", "create", "--name", "日本電気", "--type", "Person", "--id", "person:nec", "--json")
    ok("add", "person:nec", "LEADS", "Core", "--source", "x", "--since", "2025-06-01")
    rows = [line for line in cli("show", "Core", tty=True)[1].splitlines() if "LEADS" in line]
    assert (
        len({cells(row.partition("20")[0].replace("\x1b[38;5;166m", "").replace("\x1b[0m", "")) for row in rows}) == 1
    )


def test_a_scheduled_fact_is_no_conflict_today(ok):
    ok("settle", claims(ok)[0], "--yes")
    r = ok("add", "Ann Lee", "LEADS", "Core", "--source", "x", "--since", "2090-01-01")
    assert r["data"]["conflict"] and "next" not in r
    assert ok()["data"]["conflicts"] == 0 and ok("conflicts")["data"] == []
    assert all("conflict" not in f for f in ok("show", "Core")["data"]["facts"])


def test_add_passes_on_what_the_library_warned_about(ok):
    [said] = ok("add", "Ann Lee", "LEADS", "Bo Ray", "--source", "x")["warnings"]
    assert "person:bo-ray" in said


def test_a_failed_batch_says_how_much_was_written(bad, tmp_path):
    good = {"entities": [{"name": "Cy", "type": "Person"}]}
    (tmp_path / "f.jsonl").write_text(json.dumps(good) + "\n{not json\n")
    e = bad("upsert", "facts", "f.jsonl", "--jsonl", "--batch-size", "1", "--json")
    assert "lines 1-1" in e["warnings"][-1]


@pytest.mark.parametrize(
    "argv",
    [
        ["relation", "list", "--typ", "LEADS"],
        ["retreive", "Core"],
        ["entity", "get", "person:none"],
        ["show"],
        ["--resolver", "x", "status"],
    ],
)
def test_a_person_and_an_agent_get_the_same_code_field_and_hint(cli, monkeypatch, argv):
    full = cli(*argv, "-v", tty=True)[2]
    short = cli(*argv, "--color", "never", tty=True)[2]
    monkeypatch.setenv("AI_AGENT", "1")
    e = json.loads(cli(*argv, "--json", tty=True)[2])["error"]
    for said in (full, short):
        assert f"error[{e['code']}]" in re.sub(r"\x1b\[[\d;]*m", "", said)
        assert ("field: " + e["field"] in said) if "field" in e else "field: " not in said
        assert e.get("hint", "") in said
