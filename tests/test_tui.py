import asyncio
import contextlib
import re
import shlex
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

pytest.importorskip("textual")

from textual.worker import WorkerCancelled

from selfgraph import SelfGraph, SQLiteStore, _ops
from selfgraph._look import cells
from selfgraph.cli import build_parser, main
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


def drive(tmp_path, steps, size=(120, 40), seeded=True, moving=False, kind=GraphApp, schema=SCHEMA, **settings):
    """Run steps against the app on a store.

    @param tmp_path (Path): folder for the store.
    @param steps (Callable): takes the app, its pilot, and the graph.
    @param size (tuple[int, int]): the terminal size.
    @param seeded (bool): store the facts of seed first.
    @param moving (bool): play the animations.
    @param kind (type): the app to run.
    @param schema (dict): the graph schema.
    @param settings (Any): graph settings.
    @return (Any): what steps returns.
    """
    path = str(tmp_path / "graph.sqlite")

    async def go():
        async with SelfGraph(store=SQLiteStore(path), schema=schema) as graph:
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
            with contextlib.suppress(WorkerCancelled):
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
        assert "“Bo leads Core now.”" in text and "1 conflict to fix" in text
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
        await press(app, pilot, *["down"] * [r.from_entity for r in case.relations].index(keep))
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
        await press(app, pilot, "enter", "down", "enter", "up", "tab", "escape")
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
        await press(app, pilot, "enter", "enter", "down", "enter", "enter")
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
        assert app.launch is None and shown(app) == done and "1 conflict to fix" in done

    drive(tmp_path, steps, moving=True)


def test_a_key_skips_the_launch(tmp_path, monkeypatch):
    monkeypatch.setattr(launch, "time", SimpleNamespace(monotonic=lambda: 100.0))

    async def steps(app, pilot, graph):
        assert app.launch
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
        await press(app, pilot, "R", "5")
        while app.view.types[app.view.type] != "KNOWS":
            await press(app, pilot, "tab")
        assert len(app.view.map.stations) == 4

    drive(tmp_path, steps)


def test_a_decision_that_changed_shows_when_it_changed(tmp_path):
    async def steps(app, pilot, graph):
        [decision] = app.snapshot.decisions.values()
        await graph.decisions.update(decision.id, status="reversed")
        await press(app, pilot, "R", "6")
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
    monkeypatch.setitem(sys.modules, "rich", None)
    assert main(argv) == 1
    err = capsys.readouterr().err
    assert "missing_package" in err and "selfgraph[tui]" in err
    assert not Path(tmp_path / "graph.sqlite").exists()


def read(tmp_path, steps, schema=SCHEMA, seeded=True):
    """Run steps against a graph with no app. @param steps (Callable): takes the graph. @return (Any): its result."""

    async def go():
        async with SelfGraph(store=SQLiteStore(str(tmp_path / "graph.sqlite")), schema=schema) as graph:
            if seeded:
                await seed(graph)
            return await steps(graph)

    return asyncio.run(go())


def test_hiding_a_conflict_asks_again_before_the_next_delete(tmp_path):
    async def steps(app, pilot, graph):
        for a, b in (("person:ann", "team:x"), ("person:bo", "team:y")):
            for n, name in enumerate(("One", "Two")):
                await graph.entities.create(f"{name} {b[-1]}", "Team", id=f"{b}{n}")
                await graph.relations.create(a, "WORKS_IN", f"{b}{n}", event_time=f"202{n}-01-01")
        await press(app, pilot, "R", "4")
        guesses = [c for c in app.snapshot.cases if not c.limited]
        app.view.open(guesses[0])
        await press(app, pilot, "down", "enter")
        assert app.view.sure
        await press(app, pilot, "b")
        assert app.view._case() is not guesses[0] and not app.view.sure
        await press(app, pilot, "down", "enter")
        assert len((await graph.relations.list(type="WORKS_IN")).items) == 4

    drive(tmp_path, steps)


def test_today_leaves_out_a_scheduled_fact_and_keeps_one_that_ends_later(tmp_path):
    async def steps(graph):
        ahead = datetime.now(timezone.utc) + timedelta(days=30)
        [mentors] = (await graph.relations.list(type="MENTORS")).items
        await graph.relations.end(mentors.id, at=ahead)
        await graph.relations.create("person:ann", "KNOWS", "person:bo", event_time=ahead)
        found = await data.load(graph)
        listed = {r.id for r in (await graph.relations.list()).items}
        assert {r.id for r in found.live} == listed
        said = {found.sentence(r) for r in found.live}
        assert "Bo mentors Ann" in said and "Ann knows Bo" not in said
        assert found.gone == []

    read(tmp_path, steps)


def test_a_past_day_ends_before_the_next_midnight(tmp_path):
    async def steps(graph):
        await graph.relations.create("person:ann", "KNOWS", "person:bo", event_time="2025-06-02T00:00:00Z")
        [mentors] = (await graph.relations.list(type="MENTORS")).items
        await graph.relations.end(mentors.id, at="2025-06-02T00:00:00Z")
        for day, said in ((1, "Bo mentors Ann"), (2, "Ann knows Bo")):
            found = await data.load(graph, date(2025, 6, day))
            held = {found.sentence(r) for r in found.live} - {"Ann leads Core", "Bo leads Core"}
            assert held == {said}
            proof = await data.prove(graph, found, "what does Ann know or who mentors Ann")
            assert all(said[:8] in c.text or "leads" in c.text for c in proof.claims)

    read(tmp_path, steps)


def test_a_past_day_shows_decisions_as_they_stood(tmp_path):
    async def steps(graph):
        for title, at in (("Adopt Kafka", "2024-02-01"), ("Adopt Redis", "2030-02-01")):
            await graph.decisions.create(title, rationale="Fast queues.", event_time=at, outcome_entity="team:core")
        kafka = next(d for d in (await graph.decisions.list()).items if d.title == "Adopt Kafka")
        await graph.decisions.update(kafka.id, status="reversed")
        yesterday = datetime.now(timezone.utc).date() - timedelta(days=1)
        found = await data.load(graph, yesterday)
        assert "Adopt Redis" not in {d.title for d in found.decisions.values()}
        assert found.decisions[kafka.id].status == kafka.status != "reversed"
        proof = await data.prove(graph, found, "why adopt kafka")
        assert proof.decision is None or proof.decision.status == kafka.status
        assert any(slot.label == "Adopt Kafka" for slot in data.slots(found))

    read(tmp_path, steps)


def test_the_history_of_a_past_day_ends_on_it(tmp_path):
    async def steps(app, pilot, graph):
        app.read_day(date(2024, 6, 1))
        await settled(app, pilot)
        await press(app, pilot, "1")
        text = shown(app)
        assert "Bo leads Core" not in text and "true now" not in text and "true on 1 June 2024" in text

    drive(tmp_path, steps)


@pytest.mark.parametrize("keep", [(0, 1), (0, 2), (1, 2)])
def test_a_limit_above_one_surfaces_the_excess_and_keeps_what_was_picked(tmp_path, keep):
    schema = {
        "entities": [{"name": "Person"}, {"name": "Team"}],
        "relations": [
            {"type": "WORKS_IN", "from": {"types": ["Person"], "max_count": 2}, "to": {"types": ["Team"]}},
        ],
    }

    async def steps(graph):
        await graph.entities.create("Ann", "Person")
        for n in range(3):
            await graph.entities.create(f"T{n}", "Team")
            await graph.relations.create("person:ann", "WORKS_IN", f"team:t{n}", event_time=f"202{n}-01-01")
        [case] = (await data.load(graph)).cases
        assert (case.allowed, len(case.relations)) == (2, 3)
        await data.settle(graph, [case.relations[i] for i in keep], case, "me")
        left = (await graph.relations.list(type="WORKS_IN")).items
        assert {r.id for r in left} == {case.relations[i].id for i in keep}
        assert (await data.load(graph)).cases == []

    read(tmp_path, steps, schema, seeded=False)


def test_an_open_conflict_keeps_its_pick_when_another_writer_removes_a_claim(tmp_path):
    async def steps(app, pilot, graph):
        await graph.entities.create("Cy", "Person")
        await graph.relations.create("person:cy", "LEADS", "team:core", event_time="2023-01-01")
        await press(app, pilot, "R", "4", "down", "down")
        first, _, third = app.view._case().relations
        await graph.relations.delete(first.id)
        await press(app, pilot, "R")
        assert [r.id for r in app.view._case().relations][1] == third.id and app.view.picks == [third.id]
        await graph.relations.delete(third.id)
        await graph.relations.create("person:bo", "LEADS", "team:core", event_time="2026-01-01")
        await press(app, pilot, "R")
        assert shown(app).strip() and app.view.picks != [third.id]

    drive(tmp_path, steps)


def test_an_agent_joins_the_namespace_on_screen_of_a_read_only_app(tmp_path, monkeypatch):
    ran = []

    async def steps(app, pilot, graph):
        async def spawn(*command, **options):
            ran.append(command)
            raise OSError("not run")

        monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
        app._given = {"namespace": "default", "namespace_from": "branch", "read_only": True, "store": "sqlite"}
        app._switch_to("other")
        await settled(app, pilot)
        assert app.graph.namespace == "other"
        app.install("claude")
        await settled(app, pilot)

    drive(tmp_path, steps, read_only=True)
    [command] = ran
    args = build_parser().parse_args(command[command.index("install") :])
    assert (args.agents, args.namespace, args.namespace_from, args.read_only) == (["claude"], "other", "off", True)


def test_a_switch_leaves_a_branch_namespace_and_the_store_closes_once(tmp_path, monkeypatch):
    from selfgraph.tui import app as tui

    closed = []
    shut = SQLiteStore.close

    async def close(store):
        closed.append(store)
        await shut(store)

    async def run_async(app, **_):
        async with app.run_test() as pilot:
            await settled(app, pilot)
            for name in ("one", "two"):
                app._switch_to(name)
                await settled(app, pilot)
                assert app.graph.namespace == name

    monkeypatch.setattr(SQLiteStore, "close", close)
    monkeypatch.setattr(GraphApp, "run_async", run_async)
    monkeypatch.setenv("TEXTUAL_ANIMATIONS", "none")
    settings = GraphSettings(store="sqlite", uri=str(tmp_path / "graph.sqlite"), namespace_from="worktree")
    monkeypatch.chdir(Path(__file__).parent)
    asyncio.run(tui._run(settings, False, {}))
    assert len(closed) == 1


def test_a_long_source_reads_without_its_overlap_repeated(tmp_path):
    text = " ".join(f"Sentence number {n} says something new." for n in range(200))

    async def steps(graph):
        done = await graph.insert.text(text, source_id="long", chunk_size=300, chunk_overlap=120)
        assert (await data.texts(graph, [done.source_version]))[done.source_version] == text

    read(tmp_path, steps, seeded=False)


def test_a_fact_written_by_hand_names_no_source(tmp_path):
    async def steps(graph):
        made = await graph.relations.create("person:ann", "KNOWS", "person:bo")
        assert (await data.load(graph)).source(made.id) == ""
        facts = {"relations": [{"from_entity": "person:ann", "type": "KNOWS", "to_entity": "person:bo"}]}
        await graph.insert.facts(facts, source_id="note:later")
        assert (await data.load(graph)).source(made.id) == "note:later"

    read(tmp_path, steps)


def test_replacements_are_found_once_a_snapshot(tmp_path):
    async def steps(graph):
        [mentors] = (await graph.relations.list(type="MENTORS")).items
        await graph.relations.end(mentors.id, at="2025-06-01")
        new = await graph.relations.create("person:bo", "MENTORS", "team:core", event_time="2025-06-01")
        found = await data.load(graph)
        assert data.replacement(found, found.gone[0]).id == new.id
        found.relations = None
        assert data.replacement(found, found.gone[0]).id == new.id

    read(tmp_path, steps)


def test_a_redraw_while_painting_keeps_the_picture(tmp_path):
    async def steps(app, pilot, graph):
        paint = app.stage._paint
        app.stage._paint = lambda c: (paint(c), app.stage.redraw())
        app.stage.redraw()
        assert app.stage.render_line(0).text.strip()

    drive(tmp_path, steps)


def test_an_app_that_fails_exits_with_one(tmp_path, monkeypatch):
    from selfgraph.tui import app as tui

    async def run_async(app, **_):
        app._return_code = 1

    monkeypatch.setattr(GraphApp, "run_async", run_async)
    assert tui.run_tui(GraphSettings(store="sqlite", uri=str(tmp_path / "graph.sqlite"))) == 1


def test_a_short_date_names_another_year():
    this = datetime.now(timezone.utc).date().replace(month=4, day=9)
    assert data.day(this, long=False) == "09 Apr" and data.day(date(2019, 4, 9), long=False) == "Apr '19"


def test_the_copied_command_connects_the_graph_on_screen(tmp_path):
    async def steps(app, pilot, graph):
        app.joined = ["claude"]
        app._switch_to("other")
        await settled(app, pilot)
        assert app.joined == []
        app.copy = lambda text, said: copied.append(text)
        await press(app, pilot, "c")
        assert "--namespace other" in copied[0] and copied[0].endswith("install claude")

    copied = []
    drive(tmp_path, steps)


SERVICES = [
    "Payments owns the Billing API and the Ledger.",
    "The Billing API depends on Login and the Ledger, and keeps its data in Postgres.",
]


def test_the_quote_says_the_relation_and_not_only_both_names(tmp_path):
    ends = [("system:api", "DEPENDS_ON", "system:ledger"), ("team:pay", "OWNS", "system:ledger")]
    names = {"system:api": "Billing API", "system:ledger": "Ledger", "team:pay": "Payments"}

    async def steps(app, pilot, graph):
        facts = {
            "entities": [{"id": id, "type": id.partition(":")[0].title(), "name": name} for id, name in names.items()]
        }
        facts["relations"] = [fact(*end, "2025-01-01") for end in ends]
        await graph.insert.text(" ".join(SERVICES), source_id="note:services", facts=facts)
        await press(app, pilot, "R")
        held = {r.type: r for r in app.snapshot.live}
        assert (await data.quote(graph, app.snapshot, held["DEPENDS_ON"]))[0] == SERVICES[1]
        assert (await data.quote(graph, app.snapshot, held["OWNS"]))[0] == SERVICES[0]
        [claim] = await data._stated(graph, app.snapshot, [held["DEPENDS_ON"]])
        assert claim.lines[claim.at[0]] == SERVICES[1]
        app.walk("system:api", "system:ledger")
        await settled(app, pilot)
        assert "depends on Login" in shown(app)

    drive(tmp_path, steps, seeded=False)


@pytest.mark.parametrize("width", range(70, 150, 3))
def test_a_wrapped_passage_hides_no_word(tmp_path, width):
    said = "Maya Chen leads Core and works from Lisbon. Core owns Login and Search. Login stores sessions in Redis."

    async def steps(app, pilot, graph):
        lines = tuple(data.sentences(said))
        claims = [data.Claim("Core owns Login.", "note:core", "", lines, (1, 1))]
        app.show("ask")
        app.view.show(data.Proof("who owns Login", "answerable", [], None, claims, 1, ""))
        assert said in " ".join(re.sub("[\u2500-\u257f]", " ", shown(app)).split())

    drive(tmp_path, steps, size=(width, 40))


@pytest.mark.parametrize("kind", [GraphApp, StripApp])
def test_a_planned_start_and_end_show_when_their_day_comes(tmp_path, monkeypatch, kind):
    async def steps(app, pilot, graph):
        ahead = datetime.now(timezone.utc) + timedelta(days=30)
        [mentors] = (await graph.relations.list(type="MENTORS")).items
        await graph.relations.end(mentors.id, at=ahead)
        await graph.relations.create("person:ann", "KNOWS", "person:bo", event_time=ahead + timedelta(days=1))

        async def said():
            app._poll()
            await settled(app, pilot)
            return {app.loaded.sentence(r) for r in app.loaded.live} & {"Bo mentors Ann", "Ann knows Bo"}

        assert await said() == {"Bo mentors Ann"}
        for days, left in ((0, set()), (1, {"Ann knows Bo"})):
            monkeypatch.setattr(_ops, "now", lambda days=days: ahead + timedelta(days=days, seconds=1))
            assert await said() == left
        assert app.loaded.due is None and not await app._changed()

    drive(tmp_path, steps, kind=kind, size=(120, 40) if kind is GraphApp else (100, 6))


@pytest.mark.parametrize("read_only", [True, False])
def test_the_copied_command_keeps_a_read_only_app_read_only(tmp_path, read_only):
    async def steps(app, pilot, graph):
        return app.install_line("claude")

    line = drive(tmp_path, steps, read_only=read_only)
    args = build_parser().parse_args(shlex.split(line)[1:])
    assert (args.agents, bool(args.read_only)) == (["claude"], read_only)


CHANGES = {
    "update": lambda held, id: held.update(id, set_properties={"note": "checked"}),
    "correct": lambda held, id: held.correct(id, event_time="2023-05-01"),
    "certify": lambda held, id: held.certify(id, by="Cy"),
}


@pytest.mark.parametrize("change", CHANGES)
@pytest.mark.parametrize("changed", ["kept", "deleted"])
def test_a_fact_changed_while_deciding_stops_the_settling(tmp_path, changed, change):
    async def steps(app, pilot, graph):
        await press(app, pilot, "enter")
        case = app.snapshot.cases[0]
        newer, older = case.relations
        await press(app, pilot, "down", "enter")
        assert app.view.sure
        r = newer if changed == "deleted" else older
        await CHANGES[change](graph.relations, r.id)
        before = (await graph.relations.list(type="LEADS")).items
        await press(app, pilot, "enter")
        assert (await graph.relations.list(type="LEADS")).items == before and not app.view.sure
        assert {r.certified_by for r in before} <= {None, "Cy"}
        case = app.snapshot.cases[0]
        await press(app, pilot, *["down"] * case.relations.index(next(r for r in case.relations if r.id == older.id)))
        await press(
            app, pilot, *["enter"] * (1 + bool(data.fates([r for r in case.relations if r.id == older.id], case)[1]))
        )
        assert [r.id for r in (await graph.relations.list(type="LEADS")).items] == [older.id]

    drive(tmp_path, steps)


def test_a_settling_that_fails_halfway_writes_nothing(tmp_path, monkeypatch):
    async def steps(graph):
        [case] = (await data.load(graph)).cases
        monkeypatch.setattr(_ops, "delete_relation", lambda *_: 1 / 0)
        with pytest.raises(ZeroDivisionError):
            await data.settle(graph, [case.relations[1]], case, "me")
        rows = (await graph.relations.list(type="LEADS")).items
        assert len(rows) == 2 and not any(r.certified_by for r in rows)

    read(tmp_path, steps)


VIEWS = ["history", "ask", "facts", "settle", "map", "time", "replay", "walk", "reach"]


@pytest.mark.parametrize("size", [(128, 36), (80, 24), (48, 16)])
def test_a_number_opens_its_view_from_every_view(tmp_path, size):
    async def steps(app, pilot, graph):
        for start in VIEWS:
            for n, name in enumerate(VIEWS, 1):
                app.show(start)
                app.press(str(n))
                assert app.view.name == name, (start, n)

    drive(tmp_path, steps, size=size)


def test_a_key_does_one_thing_in_every_view(tmp_path):
    same = {"tab": "next|sort|decision", "c": "copy", "o": "open the source", "t": "day", "/": "search|again|another"}

    async def steps(app, pilot, graph):
        await app.graph.entities.create("Cy", "Person")
        await press(app, pilot, "R", "2", *"who leads core", "enter")
        seen = {}
        for name in VIEWS:
            app.show(name)
            for key, text in app.view.hints():
                seen.setdefault(key, set()).add(text)
        assert not {"s", "d", "y"} & set(seen)
        for key, means in same.items():
            assert all(re.search(means, text) for text in seen[key]), (key, seen[key])

    drive(tmp_path, steps)


@pytest.mark.parametrize("size", [(128, 36), (80, 24)])
def test_help_lists_every_key_of_the_view_it_was_opened_from(tmp_path, size):
    async def steps(app, pilot, graph):
        for name in VIEWS:
            app.show(name)
            hints = app.view.hints()
            await press(app, pilot, "question_mark")
            assert all(text in shown(app) for _, text in hints), name

    drive(tmp_path, steps, size=size)


@pytest.mark.parametrize(("width", "named"), [(128, 9), (80, 4)])
def test_the_first_line_names_the_views_and_opens_the_one_clicked(tmp_path, width, named):
    async def steps(app, pilot, graph):
        line = shown(app).split("\n")[0]
        assert [f"{n} {view.tab}" in line for n, view in enumerate(app.main, 1)].count(True) == named
        assert "4 Conflicts 1" in line and "? help" in line
        await pilot.click(offset=(line.index("Facts"), 0))
        assert app.view.name == "facts"

    drive(tmp_path, steps, size=(width, 24))


def test_both_sides_of_a_conflict_show_in_a_small_terminal(tmp_path):
    async def steps(app, pilot, graph):
        await press(app, pilot, "4")
        assert "note:new" in shown(app) and "note:old" in shown(app)

    drive(tmp_path, steps, size=(80, 24))


def test_space_keeps_any_two_of_three_facts(tmp_path):
    schema = {
        "entities": [{"name": "Person"}, {"name": "Team"}],
        "relations": [
            {"type": "WORKS_IN", "from": {"types": ["Person"], "max_count": 2}, "to": {"types": ["Team"]}},
        ],
    }

    async def steps(app, pilot, graph):
        await graph.entities.create("Ann", "Person")
        for n in range(3):
            await graph.entities.create(f"T{n}", "Team")
            await graph.relations.create("person:ann", "WORKS_IN", f"team:t{n}", event_time=f"202{n}-01-01")
        await press(app, pilot, "R", "4", "down", "down", "space")
        newest, middle, oldest = app.snapshot.cases[0].relations
        assert set(app.view.picks) == {newest.id, oldest.id}
        await press(app, pilot, "up", "space", "up", "space", "down", "down")
        assert set(app.view.picks) == {newest.id, middle.id}

    drive(tmp_path, steps, seeded=False, schema=schema)


def test_a_replay_column_hides_and_comes_back(tmp_path):
    async def steps(app, pilot, graph):
        await press(app, pilot, "7", "right", "minus")
        name = app.view._column()
        assert app.view.hidden == {name} and name == app.view._shown()[1]
        await press(app, pilot, "minus")
        assert not app.view.hidden

    drive(tmp_path, steps)


def test_a_number_typed_first_leaves_the_question_line(tmp_path):
    async def steps(app, pilot, graph):
        await press(app, pilot, "2", "4")
        assert app.view.name == "settle" and not app.prompting
        await press(app, pilot, "2", "question_mark")
        assert app.view.name == "keys"
        await press(app, pilot, "2", *"in 4")
        assert app.prompting and app.query_one("#prompt").value == "in 4"

    drive(tmp_path, steps)
