import asyncio
import sys
from datetime import date
from pathlib import Path
from types import SimpleNamespace

import pytest

pytest.importorskip("textual")

from selfgraph import SelfGraph, SQLiteStore
from selfgraph._look import cells
from selfgraph.cli import main
from selfgraph.runtime import GraphSettings
from selfgraph.tui import data, launch
from selfgraph.tui.app import GraphApp, StripApp

SCHEMA = {
    "entities": [{"name": "Person"}, {"name": "Team"}],
    "relations": [{"type": "LEADS", "from": {"types": ["Person"]}, "to": {"types": ["Team"], "max_count": 1}}],
}


def fact(a, type, b, when):
    """One relation input. @param a (str): from. @param type (str): type. @param b (str): to. @param when (str): start."""
    return {"from_entity": a, "type": type, "to_entity": b, "event_time": when}


async def seed(graph):
    """Store two sourced facts that disagree, a third, and a decision. @param graph (SelfGraph): the graph."""
    people = [{"id": f"person:{n.lower()}", "type": "Person", "name": n} for n in ("Ann", "Bo")]
    old = {"entities": [*people, {"type": "Team", "name": "Core"}]}
    old["relations"] = [fact("person:ann", "LEADS", "team:core", "2024-01-10")]
    old["decisions"] = [{"title": "Split Core", "rationale": "Too big.", "outcome_entity": "team:core"}]
    await graph.insert.text("Ann leads Core. Bo is new.", source_id="note:old", facts=old)
    new = {"entities": people, "relations": [fact("person:bo", "LEADS", "team:core", "2025-03-01")]}
    new["relations"].append(fact("person:bo", "MENTORS", "person:ann", "2025-03-02"))
    await graph.insert.text("Bo leads Core now.", source_id="note:new", facts=new)


def drive(tmp_path, steps, size=(120, 40), seeded=True, moving=False, kind=GraphApp, **settings):
    """Run steps against the app on a store.

    @param tmp_path (Path): folder for the store.
    @param steps (Callable): takes the app, its pilot, and the graph.
    @param size (tuple[int, int]): the terminal size.
    @param seeded (bool): store the facts of seed first.
    @param moving (bool): play the animations.
    @param kind (type): the app to run.
    @param settings (Any): graph settings.
    @return (Any): what steps returns.
    """
    path = str(tmp_path / "graph.sqlite")

    async def go():
        async with SelfGraph(store=SQLiteStore(path), schema=SCHEMA) as graph:
            if seeded:
                await seed(graph)
            app = kind(graph, GraphSettings(store="sqlite", uri=path, **settings), tmp_path)
            app.animation_level = "full" if moving else "none"
            async with app.run_test(size=size) as pilot:
                await settled(app, pilot)
                return await steps(app, pilot, graph)

    return asyncio.run(go())


async def settled(app, pilot):
    """Wait until the app has drawn and no read or write is running.

    @param app (App): the app.
    @param pilot (Pilot): its pilot.
    @return (None): nothing.
    """
    for _ in range(4):
        await pilot.pause()
        if running := [w for w in app.workers if w.name != "_add"]:
            await app.workers.wait_for_complete(running)
    await pilot.pause()


async def press(app, pilot, *keys):
    for key in keys:
        await pilot.press(key)
        await settled(app, pilot)


def shown(app):
    """The text on screen. @param app (GraphApp): the app. @return (str): its rows."""
    app.stage.redraw()
    app.stage.render_line(0)
    return app.stage.canvas.text()


@pytest.mark.parametrize("size", [(160, 50), (120, 36), (80, 24), (48, 16), (30, 8)])
@pytest.mark.parametrize("seeded", [True, False])
def test_every_view_draws_at_every_size(tmp_path, size, seeded):
    async def steps(app, pilot, graph):
        for key in "123456789":
            await press(app, pilot, key)
            assert shown(app).strip()
            await press(app, pilot, "escape")
            await press(app, pilot, key, "down", "enter", "escape", "escape", "question_mark", "escape", "T")
            assert shown(app).strip()

    drive(tmp_path, steps, size, seeded)


@pytest.mark.parametrize("size", [(120, 40), (80, 24), (48, 16)])
def test_walks_to_the_other_end_of_a_fact_and_back(tmp_path, size):
    async def steps(app, pilot, graph):
        app.walk("person:bo")
        await settled(app, pilot)
        walk = app.view
        walk.at = [edge.target for edge in walk.row()].index("person:ann")
        await press(app, pilot, "down")
        assert walk.path[-1][0] == "person:ann"
        await press(app, pilot, "up")
        assert walk.path[-1][0] == "person:bo"

    drive(tmp_path, steps, size)


def test_the_history_shows_the_newest_disagreement_and_the_sentence_behind_it(tmp_path):
    async def steps(app, pilot, graph):
        text = shown(app)
        assert "+ Bo leads Core" in text and "! Ann does too, since 10 January 2024" in text
        assert "“Bo leads Core now.”" in text and "1 conflict open" in text
        assert "3 facts true now" in text
        await press(app, pilot, "o")
        assert app.view.name == "source" and "Bo leads Core now." in shown(app)

    drive(tmp_path, steps)


def test_reading_a_past_day_shows_its_facts_and_turns_writes_off(tmp_path):
    async def steps(app, pilot, graph):
        app.read_day(date(2024, 1, 10))
        await settled(app, pilot)
        assert [app.snapshot.sentence(r) for r in app.snapshot.live] == ["Ann leads Core"]
        assert not app.writable
        app.walk("person:ann")
        await press(app, pilot, "v", "x", "enter", "plus")
        assert len(app.screen_stack) == 1
        await press(app, pilot, "0")
        assert (app.as_of, len(app.snapshot.live)) == (None, 3)
        assert not any(r.certified_by for r in (await graph.relations.list()).items)

    drive(tmp_path, steps)


@pytest.mark.parametrize(
    ("keep", "left"), [("person:bo", {"person:bo": True, "person:ann": False}), ("person:ann", {"person:ann": True})]
)
def test_settling_a_conflict_ends_the_older_fact_and_deletes_a_newer_one(tmp_path, keep, left):
    async def steps(app, pilot, graph):
        await press(app, pilot, "enter")
        case = app.snapshot.cases[0]
        await press(app, pilot, str([r.from_entity for r in case.relations].index(keep) + 1))
        assert len((await graph.relations.list(type="LEADS")).items) == 2
        await press(app, pilot, "enter")
        if len(left) == 1:
            assert len((await graph.relations.list(type="LEADS")).items) == 2
            assert "It cannot be undone" in " ".join(shown(app).split())
            await press(app, pilot, "enter")
        rows = (await graph.relations.list(type="LEADS", include_invalidated=True)).items
        assert {r.from_entity: r.is_current for r in rows} == left
        assert next(r for r in rows if r.is_current).certified_by
        assert app.snapshot.cases == []

    drive(tmp_path, steps)


def test_leaving_a_conflict_writes_nothing(tmp_path):
    async def steps(app, pilot, graph):
        await press(app, pilot, "enter", "2", "enter", "1", "s", "escape")
        rows = (await graph.relations.list(type="LEADS")).items
        assert [r.certified_by for r in rows] == [None, None]

    drive(tmp_path, steps)


def test_verify_end_and_add_write_to_the_graph(tmp_path):
    async def steps(app, pilot, graph):
        app.walk("person:bo", "person:ann")
        await settled(app, pilot)
        await press(app, pilot, "v")
        [mentors] = (await graph.relations.list(type="MENTORS")).items
        assert mentors.certified_by
        await press(app, pilot, "v", "x", "escape")
        assert len((await graph.relations.list(type="MENTORS")).items) == 1
        await press(app, pilot, "x", "enter")
        assert (await graph.relations.list(type="MENTORS")).items == []
        await press(app, pilot, "h")
        assert "gone" in [edge.mark for edge in app.view.row()]
        await press(app, pilot, "plus", *"Cy", "tab", *"n1", "ctrl+s")
        await app.workers.wait_for_complete()
        assert [s.source_id for s in (await graph.sources.list()).items] == ["n1", "note:new", "note:old"]

    drive(tmp_path, steps)


def test_read_only_writes_nothing(tmp_path):
    async def steps(app, pilot, graph):
        await press(app, pilot, "enter", "enter", "2", "enter", "enter")
        app.walk("person:bo")
        await press(app, pilot, "v", "x", "enter", "plus")
        assert len(app.screen_stack) == 1
        rows = (await graph.relations.list()).items
        assert len(rows) == 3 and not any(r.certified_by for r in rows)

    drive(tmp_path, steps, read_only=True)


def test_another_writers_fact_appears_by_itself(tmp_path):
    async def steps(app, pilot, graph):
        async with SelfGraph(store=SQLiteStore(str(tmp_path / "graph.sqlite"))) as other:
            await other.relations.create("person:ann", "KNOWS", "person:bo")
        app._poll()
        await settled(app, pilot)
        assert "Ann knows Bo" in [app.snapshot.sentence(r) for r in app.snapshot.live]

    drive(tmp_path, steps)


def test_ask_joins_an_answer_to_the_sentence_that_says_it(tmp_path):
    async def steps(app, pilot, graph):
        await press(app, pilot, "2", *"who leads core", "enter")
        proof = app.view.proof
        assert {claim.source for claim in proof.claims} >= {"note:new", "note:old"}
        assert "Bo leads Core now." in shown(app)
        await press(app, pilot, "enter")
        assert app.view.name == "source"

    drive(tmp_path, steps)


def test_find_narrows_as_it_is_typed_and_opens_what_is_picked(tmp_path):
    async def steps(app, pilot, graph):
        await press(app, pilot, "slash", "b", "o")
        assert [id for id, *_ in app.view.rows] == ["person:bo"]
        await press(app, pilot, "enter")
        assert (app.view.name, app.view.path[-1][0]) == ("walk", "person:bo")
        await press(app, pilot, "slash", *"zzz", "enter")
        assert app.view.name == "walk"

    drive(tmp_path, steps)


def test_a_namespace_opens_and_one_without_facts_offers_an_agent(tmp_path):
    async def steps(app, pilot, graph):
        async with SelfGraph(store=SQLiteStore(str(tmp_path / "graph.sqlite")), namespace="other") as other:
            await other.entities.create("Zed", "Person")
        await press(app, pilot, "N", "down", "enter")
        assert app.graph.namespace == "other"
        assert "1 entity and no facts" in shown(app) and "Connect an agent" in shown(app)

    drive(tmp_path, steps)


def test_a_new_project_connects_an_agent_and_waits_for_its_first_write(tmp_path):
    async def steps(app, pilot, graph):
        assert "nothing saved" in shown(app) and "selfgraph install claude" in shown(app)
        await press(app, pilot, "enter")
        assert "Restart claude once" in shown(app) and "CLAUDE.md" in shown(app)
        assert "selfgraph" in (tmp_path / ".mcp.json").read_text()
        await press(app, pilot, "enter")
        await seed(graph)
        app._poll()
        await settled(app, pilot)
        assert "claude connected to" in shown(app) and "Bo leads Core" in shown(app)

    drive(tmp_path, steps, seeded=False)


def test_an_install_that_fails_says_why(tmp_path):
    async def steps(app, pilot, graph):
        app.set_timer = lambda *_: None
        await press(app, pilot, "enter")
        assert not app.joined and "enter runs it" in shown(app).replace(app._said, "enter runs it")
        assert ".mcp.json" in app._said

    (tmp_path / ".mcp.json").write_text("not json")
    drive(tmp_path, steps, seeded=False)
    assert (tmp_path / ".mcp.json").read_text() == "not json"


def test_a_folder_syncs_from_the_empty_screen(tmp_path):
    async def steps(app, pilot, graph):
        await press(app, pilot, "s", *"docs", "enter")
        assert [s.source_id for s in (await graph.sources.list()).items] == ["docs/a.md"]

    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "a.md").write_text("Ann works at Acme.")
    drive(tmp_path, steps, seeded=False)


def test_the_launch_gathers_climbs_and_ends_on_the_history(tmp_path, monkeypatch):
    clock = [100.0]
    monkeypatch.setattr(launch, "time", SimpleNamespace(monotonic=lambda: clock[0]))

    async def steps(app, pilot, graph):
        app._clock.pause()
        assert app.launch and "Core" not in shown(app)
        clock[0] += 1.4
        assert "SelfGraph" in shown(app) and "Core" not in shown(app)
        clock[0] += 0.5
        shown(app)
        clock[0] += 0.05
        assert "opening" in shown(app)
        clock[0] += 9
        done = shown(app)
        app._tick()
        assert app.launch is None and shown(app) == done and "1 conflict open" in done

    drive(tmp_path, steps, moving=True)


def test_a_key_skips_the_launch(tmp_path):
    async def steps(app, pilot, graph):
        await pilot.press("enter")
        assert app.launch is None and app.view.name == "history"

    drive(tmp_path, steps, moving=True)


def test_quitting_during_the_launch_is_quiet(tmp_path):
    async def steps(app, pilot, graph):
        await pilot.press("q")

    drive(tmp_path, steps, moving=True)


def test_the_strip_counts_what_is_true_and_hands_a_conflict_over(tmp_path):
    async def steps(app, pilot, graph):
        assert "1 needs you" in shown(app) and "3 facts true now" in shown(app)
        await pilot.press("ctrl+g")
        assert app.return_value == "settle"

    drive(tmp_path, steps, size=(100, 6), kind=StripApp)


def test_a_fact_from_a_thing_to_itself_and_a_type_with_many_lines_still_map(tmp_path):
    async def steps(app, pilot, graph):
        for name in ("Cy", "Dee"):
            await graph.entities.create(name, "Person")
        for a, b in (("ann", "bo"), ("bo", "cy"), ("cy", "dee")):
            await graph.relations.create(f"person:{a}", "KNOWS", f"person:{b}")
        await graph.relations.create("person:bo", "LIKES", "person:bo")
        await press(app, pilot, "R", "3")
        while app.view.types[app.view.type] != "KNOWS":
            await press(app, pilot, "s")
        assert len(app.view.map.stations) == 4

    drive(tmp_path, steps)


def test_a_decision_that_changed_shows_when_it_changed(tmp_path):
    async def steps(app, pilot, graph):
        [decision] = app.snapshot.decisions.values()
        await graph.decisions.update(decision.id, status="reversed")
        await press(app, pilot, "R", "5")
        assert any("Split Core" in slot.label for slot in app.view.slots)
        assert "Split Core" in shown(app)

    drive(tmp_path, steps)


def test_stored_text_cannot_send_terminal_escapes():
    assert data.clean("a\x1b[31mb\x9b\r\nc\u202ed") == "a[31mb cd"


def test_wide_names_keep_every_row_the_width_of_the_screen(tmp_path):
    async def steps(app, pilot, graph):
        await graph.entities.create("株式会社日本電気通信システムズ", "Team", id="team:nec")
        await graph.relations.create("person:ann", "WORKS_WITH", "team:nec")
        await press(app, pilot, "R")
        for key in "13456789":
            await press(app, pilot, key)
            app.stage.redraw()
            rows = [app.stage.render_line(y) for y in range(app.size.height)]
            assert {sum(cells(s.text) for s in row) for row in rows} == {app.size.width}

    drive(tmp_path, steps)


def test_the_command_needs_a_terminal_and_the_textual_package(capsys, monkeypatch, tmp_path):
    argv = ["--store", "sqlite", "--uri", str(tmp_path / "graph.sqlite"), "tui"]
    assert main(argv) == 2
    assert "selfgraph tui needs a terminal" in capsys.readouterr().err
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        monkeypatch.setattr(stream, "isatty", lambda: True, raising=False)
    monkeypatch.delitem(sys.modules, "selfgraph.tui.app")
    monkeypatch.setitem(sys.modules, "textual", None)
    assert main(argv) == 1
    err = capsys.readouterr().err
    assert "missing_package" in err and "selfgraph[tui]" in err
    assert not Path(tmp_path / "graph.sqlite").exists()
