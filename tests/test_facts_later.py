from __future__ import annotations

import asyncio
import os
import random
import subprocess
import sys
from contextlib import suppress

import pytest
from helpers import make_store, run, unique_ns
from test_namespace import _close_while_held, _held

from selfgraph import Extraction, SelfGraph, SQLiteStore, _ops
from selfgraph.errors import ExtractionError, StoreError, ValidationError
from selfgraph.ids import source_node_id
from selfgraph.llm.base import summarize_error
from selfgraph.models import InsertWarning

KEY = "sk-proj-FAKEfakeFAKEfake0000notreal"
BASE = "Mara Lind owns the Billing Service. The Billing Service runs in Zurich and depends on Queue Seven."
NEXT = "Omar Reed owns the Billing Service. The Billing Service runs in Zurich."
GAPS = "# Empty\n\n# Also empty\n\n# Full\n\nMara Lind owns Queue Seven.\n\n# Tail\n"
TABLE = "# T\n\n| a | b |\n|---|---|\n" + "| one two | three |\n" * 40
ONE_JOB = {
    "entities": [{"name": "Thing"}],
    "relations": [{"type": "LEADS_TO", "from": {"types": ["Thing"], "max_count": 1}}],
}


def later(**options) -> SelfGraph:
    return SelfGraph(make_store(), namespace=unique_ns("facts-later"), **options)


def beside(graph: SelfGraph, **options) -> SelfGraph:
    return SelfGraph(graph.store, namespace=graph.namespace, **options)


class Counting:
    def __init__(self, before=None):
        self.calls, self.before = 0, before

    async def extract(self, document):
        self.calls += 1
        if self.before is not None:
            await self.before(document.text)
        words = [word for word in document.text.split() if word.isalnum()]
        ends = [{"type": "Thing", "name": words[0]}, {"type": "Thing", "name": words[-1]}]
        link = {"from_entity": f"thing:{words[0]}", "type": "LEADS_TO", "to_entity": f"thing:{words[-1]}"}
        return Extraction.model_validate({"entities": ends, "relations": [link]})


def corpus(n: int = 25) -> dict[str, str]:
    rng = random.Random(7)
    names = ["Mara Lind", "Omar Reed", "Acme Corp", "Billing Service", "Queue Seven", "Zurich", "Oslo", "Ledger Tool"]
    verbs = ["owns", "runs in", "depends on", "works at", "reports to", "sends invoices to"]
    lines = [f"{a} {v} {b}." for a in names for v in verbs for b in names if a != b]
    return {f"doc-{i}": f"# Note {i}\n\n" + " ".join(rng.sample(lines, 6)) + f" Item {i} is new." for i in range(n)}


async def nodes(graph: SelfGraph, label: str) -> list[dict]:
    found: list[dict] = []
    while page := await graph.store.match_nodes(graph.namespace, label, skip=len(found), limit=500):
        found += page
    return found


async def dump(graph: SelfGraph) -> dict[str, list]:
    keep = {
        "Entity": ("id", "name", "aliases", "properties_json", "source_count"),
        "Evidence": ("target_id", "source_version", "chunk_id", "quote", "start_offset"),
        "Chunk": ("id", "text", "start_offset"),
        "SourceCountWitness": ("id", "count", "evidence"),
    }
    found = {k: sorted(str([row.get(p) for p in props]) for row in await nodes(graph, k)) for k, props in keep.items()}
    relations = [r async for r in graph.relations.iterate()]
    versions = [{**row, "created_at": None, "ns": None} for row in await nodes(graph, "SourceVersion")]
    found["SourceVersion"] = sorted(str(sorted(row.items(), key=str)) for row in versions)
    return {**found, "relations": sorted(str((r.id, r.revision, r.properties, r.source_count)) for r in relations)}


async def states(graph: SelfGraph) -> dict[str, str]:
    return {row.source_id: row.state for row in await graph.insert.waiting()}


@pytest.mark.parametrize("chunking", ["tokens", "markdown"])
def test_a_later_build_gives_the_graph_of_a_normal_insert(chunking):
    async def main():
        normal, saved = later(), later()
        for sid, text in corpus().items():
            await normal.insert.text(text, source_id=sid, chunking=chunking)
            result = await saved.insert.text(text, source_id=sid, facts="later", chunking=chunking)
            assert result.relations == [] and result.entities == []
        assert "doc-15" in {hit.passage.source_id for hit in (await saved.search("Item 15")).hits}
        assert [w.source_id for w in await saved.insert.waiting()] == list(corpus())
        assert (await saved.relations.list()).items == []
        done = await saved.insert.build_facts()
        assert [s.status for s in done.sources] == ["added"] * 25 and await saved.insert.waiting() == []
        expected = await dump(normal)
        assert len(expected["relations"]) > 50 and await dump(saved) == expected
        again = await saved.insert.text(corpus()["doc-3"], source_id="doc-3", chunking=chunking)
        assert [w.code for w in again.warnings] == ["source_unchanged"]

    run(main())


@pytest.mark.parametrize("insert", ["text", "sync"])
def test_inserting_a_waiting_text_builds_it(insert):
    async def main():
        normal, saved = later(), later()
        await normal.insert.text(BASE, source_id="a")
        result = await saved.insert.text(BASE, source_id="a", facts="later")
        assert result.relations == [] and result.entities == []
        assert [h.passage.source_id for h in (await saved.search("Zurich")).hits] == ["a"]
        assert await states(saved) == {"a": "waiting"}
        await (saved.insert.sync({"a": BASE}) if insert == "sync" else saved.insert.text(BASE, source_id="a"))
        assert await saved.insert.waiting() == [] and await dump(saved) == await dump(normal)

    run(main())


@pytest.mark.parametrize(
    ("text", "options"),
    [
        (GAPS, {"chunking": "markdown"}),
        ("word \U0001f600 née " * 90, {"chunk_size": 40, "chunk_overlap": 9}),
        (TABLE, {"chunking": "markdown", "chunk_size": 60}),
        ("  \n lead and tail \n\n ", {}),
    ],
)
def test_the_text_comes_back_from_the_passages(text, options):
    seen = []

    async def note(given):
        seen.append(given)

    async def main():
        graph = later(extractor=Counting(note))
        await graph.insert.text(text, source_id="a", facts="later", **options)
        assert [s.status for s in (await graph.insert.build_facts()).sources] == ["added"]
        assert seen == [text]

    run(main())


def test_facts_an_older_version_wrote_end_the_wait():
    async def main():
        graph = later(extractor=Counting())
        await graph.insert.text(BASE, source_id="a", facts="later")
        [row] = await nodes(graph, "SourceVersion")
        await graph.store.upsert_node(graph.namespace, "SourceVersion", row["id"], {**row, "incomplete": None})
        assert await graph.insert.waiting() == []
        await graph.insert.text("Old text", source_id="b", facts="later")
        await graph.sources.retire("b")
        assert (await graph.insert.build_facts()).sources == []
        for row in await nodes(graph, "SourceVersion"):
            assert not [key for key in row if key.startswith("facts_") or key == "incomplete"]

    run(main())


def test_a_killed_process_loses_no_saved_text(tmp_path):
    path = str(tmp_path / "g.sqlite")
    code = (
        "import asyncio, os\nfrom selfgraph import SelfGraph, SQLiteStore\n"
        "class Dies:\n    async def extract(self, document):\n        os._exit(9)\n"
        "async def main():\n"
        f"    g = SelfGraph(SQLiteStore({path!r}), extractor=Dies())\n"
        "    for i in range(5):\n"
        "        await g.insert.text(f'Item {i} leads to Goal {i}', source_id=f'd{i}', facts='later')\n"
        "    await g.insert.build_facts()\nasyncio.run(main())\n"
    )
    killed = subprocess.run([sys.executable, "-c", code], env={**os.environ, "DO_NOT_TRACK": "1"}, timeout=60)
    assert killed.returncode == 9

    async def main():
        async with SelfGraph(SQLiteStore(path)) as graph:
            assert (await graph.search("Goal 3")).hits and len(await graph.insert.waiting()) == 5
            built = await graph.insert.build_facts()
            assert built.sources == [] and [w.code for w in built.warnings] == ["facts_claimed"]
            assert await states(graph) == {f"d{i}": "waiting" for i in range(5)}

    asyncio.run(main())


def test_a_replaced_text_never_gets_facts():
    async def main():
        normal, saved = later(), later()
        for graph in (normal, saved):
            await graph.insert.text(BASE, source_id="a")
        await normal.insert.text(NEXT, source_id="a", replace_source=True)
        await saved.insert.text("Old Draft owns Bad Idea.", source_id="a", facts="later", replace_source=True)
        assert (await saved.relations.list()).items == []
        await saved.insert.text(NEXT, source_id="a", facts="later", replace_source=True)
        assert (await saved.search("Draft")).hits == [] and (await saved.search("Omar")).hits
        assert len(await saved.insert.waiting()) == 1
        await saved.insert.build_facts()
        ours, theirs = [{r.id for r in (await g.relations.list()).items} for g in (saved, normal)]
        assert ours == theirs and "bad" not in str(await nodes(saved, "Entity")).lower()

    run(main())


@pytest.mark.parametrize("fails", [False, True])
@pytest.mark.parametrize("change", ["replace", "retire", "erase", "insert"])
def test_a_source_changed_during_its_extraction_gets_no_old_facts(change, fails):
    async def main():
        async def meanwhile(_):
            if change == "replace":
                await other.insert.text("Fresh leads to Start", source_id="a", replace_source=True)
            elif change == "insert":
                await other.insert.text("Alpha leads to Omega", source_id="a")
            else:
                await getattr(other.sources, change)("a")
            if fails:
                raise ExtractionError("down")

        graph = later(extractor=Counting(meanwhile))
        other = beside(graph, extractor=Counting())
        await graph.insert.text("Alpha leads to Omega", source_id="a", facts="later")
        done = await graph.insert.build_facts()
        assert (done.sources, done.warnings, await graph.insert.waiting()) == ([], [], [])
        found = [r.to_entity for r in (await graph.relations.list()).items]
        assert found == {"replace": ["thing:start"], "insert": ["thing:omega"]}.get(change, [])
        assert (await graph.sources.get("a") is None) == (change == "erase")

    run(main())


def test_a_long_error_is_cut_between_characters_as_in_typescript():
    async def main():
        async def fail(_):
            raise ExtractionError("a" + "\U0001f600" * 290)

        graph = later(extractor=Counting(fail))
        await graph.insert.text("Alpha", source_id="a", facts="later")
        await graph.insert.build_facts()
        [source] = await graph.insert.waiting()
        assert source.error == "ExtractionError: a" + "\U0001f600" * 279 + "..." and len(source.error) == 300

    run(main())


def test_two_builds_at_once_write_each_source_once():
    async def main():
        one, normal = later(), later()
        for sid, text in corpus(12).items():
            await one.insert.text(text, source_id=sid, facts="later")
            await normal.insert.text(text, source_id=sid)
        first, second = await asyncio.gather(one.insert.build_facts(), beside(one).insert.build_facts())
        assert len(first.sources) + len(second.sources) == 12
        ours, theirs = await dump(one), await dump(normal)
        assert ours["relations"] == theirs["relations"] and ours["Evidence"] == theirs["Evidence"]

    run(main())


def test_the_cleanup_leaves_a_source_alone_that_it_does_not_hold(monkeypatch):
    async def main():
        graph = later()
        for sid in "ab":
            await graph.insert.text(BASE, source_id=sid, facts="later")
        await graph.sources.retire("a")

        async def lock_keys(ns, keys):
            if keys == [source_node_id("a")]:
                await graph.sources.retire("b")

        monkeypatch.setattr(graph.store, "lock_keys", lock_keys, raising=False)
        for left in (["b"], []):
            await _ops.clear_settled(graph.store, graph.namespace)
            rows = await _ops.waiting_versions(graph.store, graph.namespace, settled=True)
            assert [row["source_id"] for row in rows] == left

    run(main())


def test_every_insert_of_a_source_holds_it_as_a_build_does(monkeypatch):
    async def main():
        graph = SelfGraph(SQLiteStore(":memory:"))
        held = []

        async def lock_keys(ns, keys):
            held.append(keys)

        monkeypatch.setattr(graph.store, "lock_keys", lock_keys, raising=False)
        await graph.insert.text(BASE, source_id="a")
        assert [source_node_id("a")] in held

    run(main())


def test_the_list_of_waiting_texts_is_whole_while_another_build_shortens_it(monkeypatch):
    async def main():
        graph = later()
        for sid in "abcd":
            await graph.insert.text(BASE, source_id=sid, facts="later")
        first = min(await graph.insert.waiting(), key=lambda row: row.source_version)
        read, pages = graph.store.match_nodes, []

        async def shorter(ns, label, **options):
            rows = await read(ns, label, **options)
            if options.get("any_of") and not pages.append(rows) and len(pages) == 1:
                await beside(graph).insert.text(BASE, source_id=first.source_id)
            return rows

        monkeypatch.setattr(_ops, "_BATCH", 2)
        monkeypatch.setattr(graph.store, "match_nodes", shorter)
        assert set("abcd") - {row.source_id for row in await graph.insert.waiting()} <= {first.source_id}

    run(main())


def test_a_failed_source_is_not_tried_again_unasked():
    async def main():
        async def fail(text):
            if text.startswith("Bad"):
                raise ExtractionError("model said no")

        extractor = Counting(fail)
        graph = later(extractor=extractor)
        for name in ("Bad", "Good"):
            await graph.insert.text(f"{name} leads to End", source_id=name, facts="later")
        done = await graph.insert.build_facts()
        assert {s.source_id: s.status for s in done.sources} == {"Bad": "failed", "Good": "added"}
        [failed] = await graph.insert.waiting()
        assert (failed.source_id, failed.state) == ("Bad", "failed") and "model said no" in (failed.error or "")
        await graph.insert.text("Bad leads to End", source_id="Bad", facts="later")
        assert (await graph.insert.build_facts()).sources == [] and extractor.calls == 2
        extractor.before = None
        assert len((await graph.insert.build_facts(retry_failed=True)).sources) == 1
        assert await graph.insert.waiting() == []

    run(main())


@pytest.mark.parametrize("redact", [False, ["corp-[0-9]+"]])
@pytest.mark.parametrize("before", ["", "x" * 230 + " "])
def test_a_stored_error_never_holds_a_secret(redact, before):
    async def main():
        async def fail(_):
            raise RuntimeError(f"{before}bad key {KEY} for corp-12345")

        graph = later(extractor=Counting(fail), redact=redact)
        await graph.insert.text("Bad leads to End", source_id="a", facts="later")
        [warning] = (await graph.insert.build_facts()).warnings
        [failed] = await graph.insert.waiting()
        for shown in (warning.message, failed.error, str(await nodes(graph, "SourceVersion"))):
            assert "bad key [redacted]" in shown and "sk-" not in shown
            assert before or ("corp-12345" in shown) is (redact is False)

    run(main())


def test_an_error_cut_in_the_llm_client_shows_no_part_of_a_key():
    for start in range(200, 300):
        assert "sk-" not in summarize_error(ExtractionError("x" * start + " " + KEY))


@pytest.mark.parametrize("error", [ExtractionError("no key", code="llm_auth_failed"), StoreError("disk full")])
def test_an_error_every_source_would_hit_stops_the_build(error):
    async def main():
        async def fail(_):
            raise error

        extractor = Counting(fail)
        graph = later(extractor=extractor)
        for i in range(3):
            await graph.insert.text(f"Item{i} leads to End", source_id=f"s{i}", facts="later")
        with pytest.raises(type(error)):
            await graph.insert.build_facts()
        assert extractor.calls == 1 and set((await states(graph)).values()) == {"waiting"}
        extractor.before = None
        assert [s.source_id for s in (await graph.insert.build_facts(limit=2)).sources] == ["s0", "s1"]

    run(main())


def test_a_save_that_stops_part_way_leaves_no_text_without_its_mark(monkeypatch):
    async def main():
        for stop in range(1, 20):
            graph, writes = later(), []
            await graph.initialize()

            def stopping(write, writes=writes, stop=stop):
                async def run(*args, **options):
                    writes.append(write.__name__)
                    if len(writes) == stop:
                        raise RuntimeError("stopped")
                    return await write(*args, **options)

                return run

            for name in ("upsert_node", "upsert_nodes", "create_edges"):
                monkeypatch.setattr(graph.store, name, stopping(getattr(graph.store, name)))
            monkeypatch.setattr(graph.store, "hold_writes", lambda: pytest.fail("held a known source"), raising=False)
            with suppress(RuntimeError):
                await graph.insert.text(BASE, source_id="a", replace_source=True, facts="later")
            assert {row["facts_state"] for row in await nodes(graph, "SourceVersion")} <= {"waiting"}
            writes += [""] * stop
            await graph.insert.text(BASE, source_id="a", replace_source=True, facts="later")
            assert await states(graph) == {"a": "waiting"}
        await graph.insert.text(BASE, source_id="a", replace_source=True, facts={})
        assert await states(graph) == {}

    run(main())


def test_an_older_saved_text_does_not_override_a_newer_fact():
    async def main():
        graph = later(extractor=Counting(), schema=ONE_JOB, contradiction="supersede")
        await graph.insert.text("Team leads to Oslo", source_id="old", facts="later")
        await graph.insert.text("Team leads to Rome", source_id="new")
        await graph.insert.build_facts()
        assert [r.to_entity for r in (await graph.relations.list()).items] == ["thing:rome"]
        await graph.sources.retire("new")
        assert [r.to_entity for r in (await graph.relations.list()).items] == ["thing:oslo"]

    run(main())


def test_close_waits_for_the_list_of_waiting_texts():
    async def main():
        graph = later()
        await graph.insert.text(BASE, source_id="a", facts="later")
        listed = await _close_while_held(graph.insert.waiting(), *_held(graph.store, "match_nodes"), graph)
        assert [row.source_id for row in listed] == ["a"]

    run(main())


GIVEN = {"entities": [{"type": "Thing", "name": "Alpha"}, {"type": "Thing", "name": "Omega"}]}
GIVEN["relations"] = [{"from_entity": "thing:alpha", "type": "LEADS_TO", "to_entity": "thing:omega"}]


@pytest.mark.parametrize("before", ["extracted", "given", "waiting", "failed", "replaced", "erased"])
def test_a_save_brings_a_text_back_that_was_retired_replaced_or_erased(before):
    async def main():
        text = "Alpha leads to Omega"
        graph, normal = later(extractor=Counting()), later(extractor=Counting())
        facts = {"given": GIVEN, "waiting": "later", "failed": "later"}.get(before)
        await graph.insert.text(text, source_id="a", facts=facts)
        if before == "replaced":
            await graph.insert.text("Beta leads to Gamma", source_id="a", replace_source=True)
            await normal.insert.text("Beta leads to Gamma", source_id="a")
        elif before == "failed":
            [row] = await nodes(graph, "SourceVersion")
            await graph.store.upsert_node(graph.namespace, "SourceVersion", row["id"], {**row, "facts_state": "failed"})
        if before != "replaced":
            await (graph.sources.erase("a") if before == "erased" else graph.sources.retire("a"))
        await graph.insert.text(text, source_id="a", facts="later")
        assert await states(graph) == {"a": "waiting"}
        assert (await graph.sources.get("a")).retired_at is None
        assert text in [hit.passage.text for hit in (await graph.search("Alpha")).hits if hit.passage]
        await graph.insert.text(text, source_id="a")
        await normal.insert.text(text, source_id="a")
        found = [sorted((r.id, r.source_count) for r in (await g.relations.list()).items) for g in (graph, normal)]
        assert found[0] == found[1] and await states(graph) == {}

    run(main())


def test_a_source_that_came_back_is_built_and_a_retired_one_is_not():
    async def main():
        extractor = Counting()
        graph = later(extractor=extractor)
        await graph.insert.text("Alpha leads to Omega", source_id="a", facts="later")
        await graph.sources.retire("a")
        assert (await graph.insert.build_facts()).sources == []
        for calls in (1, 2):
            await graph.insert.text("Alpha leads to Omega", source_id="a", facts="later")
            assert [s.status for s in (await graph.insert.build_facts()).sources] == ["added"]
            assert extractor.calls == calls
            assert [(r.to_entity, r.source_count) for r in (await graph.relations.list()).items] == [("thing:omega", 1)]
            await graph.sources.retire("a")
            assert (await graph.relations.list()).items == []

    run(main())


@pytest.mark.parametrize("facts", [GIVEN, None])
@pytest.mark.parametrize("replace", [False, True])
def test_a_text_that_has_its_facts_is_not_saved_again(facts, replace):
    async def main():
        graph, options = later(), {"source_id": "a", "replace_source": replace}
        await graph.insert.text(BASE, facts=facts, **options)
        before = await dump(graph)
        again = await graph.insert.text(BASE, facts="later", **options)
        assert [w.code for w in again.warnings] == ["source_unchanged"]
        assert await dump(graph) == before and await states(graph) == {}
        for other in ({"metadata": {"k": 1}}, {"event_time": "2024-01-01"}, {"force": True}):
            await graph.insert.text(BASE, facts="later", **options, **other)
            assert await states(graph) == {"a": "waiting"}
            await graph.insert.text(BASE, facts=facts, **options)

    run(main())


def test_a_text_without_facts_waits_whatever_its_chunking_was():
    async def main():
        graph = later()
        await graph.insert.text(BASE, source_id="empty", facts={})
        await graph.insert.text(BASE, source_id="off", extraction="off")
        await graph.insert.facts(GIVEN, source_id="apart")
        for source_id in ("empty", "off", "apart"):
            await graph.insert.text(BASE, source_id=source_id, facts="later", chunking="markdown")
        assert await states(graph) == dict.fromkeys(("empty", "off", "apart"), "waiting")

    run(main())


def test_a_late_fact_starts_when_it_is_built_or_at_the_date_of_the_save():
    async def main():
        graph = later(extractor=Counting())
        await graph.insert.text("Alpha leads to Omega", source_id="a", facts="later")
        for day in ("2023-05-06", "2024-01-02"):
            await graph.insert.text("Beta leads to Gamma", source_id="b", facts="later", event_time=day)
        saved = (await graph.insert.waiting())[0].since
        undated, dated = [s.result.relations[0] for s in (await graph.insert.build_facts()).sources]
        assert undated.event_time is None and undated.created_at > saved
        assert str(dated.event_time).startswith("2024-01-02")

    run(main())


def test_later_refuses_options_the_build_would_lose():
    async def main():
        graph = later()
        for options in (
            {"facts": "later", "resolver": "exact"},
            {"facts": "later", "extraction": "regex"},
            {"facts": "soon"},
        ):
            with pytest.raises(ValidationError) as caught:
                await graph.insert.text("a", source_id="a", **options)
            assert caught.value.field == "facts"
        with pytest.raises(ValidationError):
            await later(extraction="off").insert.build_facts()

    run(main())


def test_a_source_with_a_failed_chunk_keeps_what_it_got_and_counts_as_failed():
    class Half(Counting):
        def pop_warnings(self):
            message = f"chunk 1 failed: bad key {KEY} {'x' * 400}"
            return [InsertWarning(code="extraction_partial_failure", message=message, chunk_id="c1")]

    async def main():
        graph = later(extractor=Half())
        await graph.insert.text("Alpha leads to Omega", source_id="a", facts="later")
        assert [s.status for s in (await graph.insert.build_facts()).sources] == ["failed"]
        assert len((await graph.relations.list()).items) == 1 and await states(graph) == {"a": "failed"}
        [error] = [row.error for row in await graph.insert.waiting()]
        assert error.startswith("ExtractionError: chunk 1 failed: bad key [redacted]") and len(error) == 300
        assert (await graph.insert.build_facts()).sources == []

    run(main())


def test_a_version_that_failed_in_part_is_finished_and_not_only_added_to():
    class Half(Counting):
        failing = True

        def pop_warnings(self):
            failed = InsertWarning(code="extraction_partial_failure", message="chunk 1 failed", chunk_id="c1")
            return [failed] if self.failing else []

    class Other:
        async def extract(self, document):
            return Extraction.model_validate({"entities": [{"type": "Thing", "name": "Alpha"}]})

    async def main():
        half = Half()
        graph = later(extractor=half)
        await graph.insert.text("Alpha leads to Omega", source_id="a")
        await graph.insert.text("Alpha leads to Omega", source_id="a", facts="later")
        assert await states(graph) == {"a": "waiting"} and len((await graph.relations.list()).items) == 1
        other = SelfGraph(graph.store, namespace=graph.namespace, extractor=Other())
        await other.insert.text("Alpha leads to Omega", source_id="a")
        assert (await graph.relations.list()).items == [] and await states(graph) == {}

    run(main())


def test_a_build_reads_no_more_evidence_when_more_texts_name_the_same_fact():
    async def main():
        read, counts = [], []
        for size, facts in ((40, "later"), (80, "later"), (80, None)):
            graph = later(extractor=Counting())
            await graph.insert.sync({str(i): f"Alpha note {i} Omega" for i in range(size)})
            real, rows = graph.store.match_nodes, []

            async def seen(ns, label, *args, real=real, rows=rows, **options):
                found = await real(ns, label, *args, **options)
                rows.extend(found if label == "Evidence" else [])
                return found

            for i in range(size, size + 3):
                await graph.insert.text(f"Alpha note {i} Omega", source_id=str(i), facts=facts)
            graph.store.match_nodes = seen
            if facts:
                await graph.insert.build_facts()
            graph.store.match_nodes = real
            read.append(len(rows))
            stored = await real(graph.namespace, "SourceCountWitness", equals={}, limit=100)
            counts.append(sorted((row["target_id"], row["count"]) for row in stored))
        assert read[0] == read[1] > 0
        assert counts[1] == counts[2] != []

    run(main())
