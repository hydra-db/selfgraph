from __future__ import annotations

from collections import deque

import pytest
from helpers import cli, make_store, mcp_session, run, unique_ns

from selfgraph import Extraction, SelfGraph, _ops
from selfgraph.cli import build_parser, dispatch
from selfgraph.errors import ExtractionError, ValidationError

GIVEN = {
    "entities": [{"type": "Tool", "name": "Hand"}, {"type": "City", "name": "Oslo"}],
    "relations": [{"from_entity": "tool:hand", "type": "RUNS_IN", "to_entity": "city:oslo"}],
}


class Links:
    broken, says = False, None

    async def extract(self, document):
        if self.broken:
            raise ExtractionError("model is down")
        name = self.says or document.text.split()[0]
        ends = [{"type": "Tool", "name": name}, {"type": "City", "name": "Oslo"}]
        link = {"from_entity": f"tool:{name}", "type": "RUNS_IN", "to_entity": "city:oslo"}
        return Extraction.model_validate({"entities": ends, "relations": [link]})


def graph(extractor=None) -> SelfGraph:
    return SelfGraph(make_store(), namespace=unique_ns("later-cli"), extractor=extractor or Links())


def tools(g: SelfGraph) -> list[str]:
    return sorted(r.from_entity for r in run(g.relations.list()).items)


def lint(g: SelfGraph) -> dict[str, list[str]]:
    return {issue.code: issue.sample for issue in run(g.readiness()).lint if issue.code.startswith("facts_")}


def test_sync_saves_every_file_first_and_then_builds_their_facts(tmp_path, capsys):
    folder = tmp_path / "notes"
    folder.mkdir()
    for name in ("Alpha", "Beta"):
        (folder / f"{name}.md").write_text(f"{name} runs in Oslo")
    g = graph(extractor := Links())
    argv = ["sync", str(folder), "--facts-later", "--at-once", "2"]
    out = cli(g, argv, capsys)
    assert [(s["status"], s["result"]["counts"]["relations"]) for s in out["sources"]] == [("added", 1), ("added", 1)]
    assert tools(g) == ["tool:alpha", "tool:beta"] and lint(g) == {}
    again = cli(g, argv, capsys)
    assert again["sources"] == [] and again["counts"]["unchanged"] == 2
    (folder / "Beta.md").write_text("Gamma runs in Oslo")
    assert [s["status"] for s in cli(g, [*argv, "--dry-run"], capsys)["sources"]] == ["updated"]
    assert tools(g) == ["tool:alpha", "tool:beta"] and lint(g) == {}
    extractor.broken = True
    run(dispatch(g, build_parser().parse_args(argv)))
    assert '"failed"' in capsys.readouterr().out
    assert tools(g) == ["tool:alpha"] and lint(g) == {"facts_failed": ["notes/Beta.md"]}
    extractor.broken = False
    assert cli(g, ["build-facts"], capsys)["sources"] == []
    out = cli(g, ["build-facts", "--retry-failed", "--limit", "1"], capsys)
    assert [s["status"] for s in out["sources"]] == ["added"] and tools(g) == ["tool:alpha", "tool:gamma"]


def test_a_renamed_file_moves_with_its_facts_and_a_waiting_one_is_saved_again():
    g = graph(broken := Links())
    text, sync = "Alpha runs in Oslo", {"folder": "notes", "remove_missing": True, "facts": "later"}
    run(g.insert.sync({"a": text}, **sync))
    assert [f"{s.source_id} {s.status}" for s in run(g.insert.sync({"b": text}, **sync)).sources] == [
        "a removed",
        "b added",
    ]
    assert lint(g) == {"facts_waiting": ["b"]}
    assert len(run(g.insert.build_facts()).sources) == 1 and tools(g) == ["tool:alpha"]
    broken.broken = True
    assert [(s.source_id, s.status) for s in run(g.insert.sync({"c": text}, **sync)).sources] == [("c", "moved")]
    assert tools(g) == ["tool:alpha"] and lint(g) == {}


def test_sync_later_leaves_given_facts_alone_and_brings_a_retired_file_back():
    g, text = graph(), "Alpha runs in Oslo"
    run(g.insert.text(text, source_id="a", facts=GIVEN))
    run(g.insert.text(text, source_id="b"))
    run(g.sources.retire("b"))
    done = run(g.insert.sync({"a": text, "b": text}, facts="later")).sources
    assert [(s.source_id, s.status) for s in done] == [("a", "unchanged"), ("b", "added")]
    assert lint(g) == {"facts_waiting": ["b"]} and tools(g) == ["tool:hand"]
    run(g.insert.build_facts())
    assert tools(g) == ["tool:alpha", "tool:hand"]


@pytest.mark.parametrize("command", ["build-facts", "sync DIR --facts-later"])
def test_a_build_after_a_crash_says_what_it_skipped(command, tmp_path, capsys, caplog):
    (tmp_path / "Beta.md").write_text("Beta runs in Oslo")
    g = graph()
    run(g.insert.text("Alpha runs in Oslo", source_id="a", facts="later"))
    run(g.insert._claim(deque(run(_ops.waiting_versions(g.store, g.namespace)))))
    run(dispatch(g, build_parser().parse_args(command.replace("DIR", str(tmp_path)).split())))
    assert '"facts_claimed"' in capsys.readouterr().out
    assert any(m.startswith("facts_claimed: the build stopped at a, ") for m in caplog.messages)
    assert lint(g)["facts_waiting"][0] == "a" and tools(g) == []


def test_sync_shows_what_the_build_added_and_what_an_earlier_run_left(tmp_path, capsys):
    argv = ["sync", str(tmp_path), "--facts-later"]
    g, normal = graph(), graph()
    seen = []
    for name in ("Alpha", "Beta"):
        (tmp_path / "a.md").write_text(f"{name} runs in Oslo")
        [ours], [theirs] = (cli(one, args, capsys)["sources"] for one, args in ((g, argv), (normal, argv[:2])))
        assert ours["source_diff"] == theirs["source_diff"] and ours["status"] == theirs["status"]
        seen.append([len(ours["source_diff"][k]) for k in ("added", "retired")])
    assert seen == [[1, 0], [1, 1]]
    [again] = cli(g, [*argv, "--force"], capsys)["sources"]
    assert [len(again["source_diff"][k]) for k in ("kept", "added", "retired")] == [1, 0, 0]
    (tmp_path / "a.md").write_text("Gamma runs in Oslo")
    save = ["insert", "text", "Gamma runs in Oslo", "--facts-later", "--replace-source", "--source-id"]
    cli(g, [*save, f"{tmp_path.name}/a.md"], capsys)
    assert tools(g) == [] and lint(g) == {"facts_waiting": [f"{tmp_path.name}/a.md"]}
    [left] = cli(g, argv, capsys)["sources"]
    assert left["status"] == "updated" and len(left["source_diff"]["added"]) == 1


REFUSED = {
    "sync DIR --at-once 2": "needs --facts-later",
    "sync DIR --facts-later --resolver exact": "settings of the graph that builds",
    "sync DIR --facts-later --at-once 0": "at least 1",
    "sync DIR --facts-later --at-once 0 --dry-run": "at least 1",
    "insert text Alpha --facts-later --facts -": "saves a text without facts",
}


def test_sync_saves_nothing_when_the_graph_cannot_build(tmp_path):
    (tmp_path / "a.md").write_text("Alpha runs in Oslo")
    g = SelfGraph(make_store(), namespace=unique_ns("later-cli"), extraction="off")
    with pytest.raises(ValidationError, match="extraction off"):
        run(dispatch(g, build_parser().parse_args(["sync", str(tmp_path), "--facts-later"])))
    assert run(g.insert.waiting()) == [] and run(g.sources.list()).items == []


@pytest.mark.parametrize("command", REFUSED)
def test_flags_that_do_not_fit_are_refused(tmp_path, command):
    (tmp_path / "a.md").write_text("Alpha runs in Oslo")
    g = graph()
    with pytest.raises(ValidationError, match=REFUSED[command]):
        run(dispatch(g, build_parser().parse_args(command.replace("DIR", str(tmp_path)).split())))
    assert run(g.insert.waiting()) == []


def test_mcp_saves_a_text_and_builds_its_facts_and_in_core_retires_none():
    text, saw = "Mara Lind owns the Billing Service.", {"entities": [{"type": "Tool", "name": "Saw"}]}

    async def main(srv):
        saved = await srv.insert_text(text, source_id="a", facts_later=True)
        assert saved["relations"] == []
        issues = {issue["code"]: issue for issue in (await srv.check_readiness())["lint"]}
        assert issues["facts_waiting"]["sample"] == ["a"]
        built = await srv.build_facts(at_once=2)
        assert [s["status"] for s in built["sources"]] == ["added"] and built["sources"][0]["result"]["relations"]
        assert "facts_waiting" not in {issue["code"] for issue in (await srv.check_readiness())["lint"]}
        with pytest.raises(ValidationError) as caught:
            await srv.insert_text("a", facts={"entities": []}, facts_later=True)
        assert caught.value.field == "facts_later"
        g = await srv._graph_handle()
        await SelfGraph(g.store, namespace=g.namespace, extractor=Links()).insert.sync({"a": text})
        await g.insert.sync({"a": text}, force=True, facts="later")
        assert "stored_kept" in {w["code"] for w in (await srv.build_facts())["warnings"]}
        for call in ({}, {"retry_failed": True}, {"retry_failed": True}):
            await srv.insert_text(text, source_id="a", facts=saw)
            assert {"tool:mara", "thing:mara-lind"} == {r.from_entity for r in (await g.relations.list()).items}
            assert [(w.state, w.error) for w in await g.insert.waiting()] == [("failed", _ops.CANNOT_RETIRE)]
            again = await srv.build_facts(**call)
            assert again["sources"] == [] and len(again["warnings"]) == len(call)
        await SelfGraph(g.store, namespace=g.namespace, extraction="regex").insert.build_facts(retry_failed=True)
        assert [r.from_entity for r in (await g.relations.list()).items] == ["thing:mara-lind"]
        assert await g.insert.waiting() == []

    with mcp_session("later-mcp", tools="core", extraction="regex") as srv:
        run(main(srv))


@pytest.mark.parametrize("failed", [False, True])
@pytest.mark.parametrize("change", [{"force": True}, {"metadata": {"a": {"k": 1}}}])
@pytest.mark.parametrize(
    ("then", "kept"),
    [
        (None, ["tool:alpha"]),
        ({"text": "Gamma runs in Oslo"}, ["tool:alpha", "tool:gamma"]),
        ({"facts": GIVEN}, ["tool:hand"]),
        ({"facts": GIVEN, "replace_source": True, "restate": False}, ["tool:hand", "tool:old"]),
    ],
)
def test_a_text_synced_again_drops_what_it_no_longer_yields(then, kept, change, failed):
    async def main():
        g, text = graph(extractor := Links()), "Alpha runs in Oslo"
        extractor.says = "Old"
        await g.insert.sync({"a": text})
        await g.insert.sync({"a": text}, **change, facts="later")
        extractor.says, extractor.broken = None, failed
        assert not failed or (await g.insert.build_facts()).sources
        extractor.broken = False
        if then is not None:
            await g.insert.text(**{"text": text, "source_id": "a", **then})
        await g.insert.build_facts(retry_failed=True)
        assert sorted(r.from_entity for r in (await g.relations.list()).items) == kept
        assert await g.insert.waiting() == []

    run(main())
