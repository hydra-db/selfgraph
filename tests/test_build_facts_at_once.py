from __future__ import annotations

import asyncio
from collections import deque
from datetime import timedelta

import pytest
from helpers import run
from test_facts_later import Counting, beside, dump, later, states

import selfgraph.insert as insert_module
from selfgraph import Extraction, SelfGraph
from selfgraph.errors import ExtractionError, ValidationError

SCHEMA = {
    "entities": [{"name": "Person"}, {"name": "Product"}, {"name": "Project"}],
    "relations": [{"type": "OWNS", "from": {"types": ["Person"]}, "to": {"types": ["Product"]}}],
}


async def save(graph: SelfGraph, count: int) -> None:
    for i in range(count):
        await graph.insert.text(f"Item {i} is here", source_id=f"s{i}", facts="later")


class SlowLLM:
    def __init__(self, least: int) -> None:
        self.running, self.most, self.least = 0, 0, least

    async def generate(self, *, system, user, output):
        kind = next(iter(output.model_fields))
        number = user.split("Item ")[-1].split(" ")[0]
        self.running += kind == "entities"
        self.most = max(self.most, self.running)
        while number == "0" and self.most < self.least:
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.3 if number == "0" else 0.02)
        self.running -= kind == "entities"
        if kind == "entities":
            named = [{"type": "Person", "name": f"Owner {number}"}]
            return {kind: [*named, {"type": "Project", "name": "Atlas"}] if number == "0" else named}
        if kind == "relations":
            return {kind: [{"from_name": f"Owner {number}", "type": "OWNS", "to_name": "Atlas"}]}
        return {kind: []}


@pytest.mark.parametrize("schema", [None, SCHEMA])
def test_extracting_several_texts_at_once_gives_the_serial_graph(schema):
    async def main():
        found = []
        for at_once in (1, 4):
            llm = SlowLLM(min(at_once, 2))
            graph = later(llm=llm, schema=schema)
            await save(graph, 8)
            done = await graph.insert.build_facts(at_once=at_once)
            assert [s.source_id for s in done.sources] == [f"s{i}" for i in range(8)]
            assert llm.most == 1 if at_once == 1 else 1 < llm.most <= 4
            found.append(await dump(graph))
        assert found[0] == found[1] and len(found[0]["relations"]) == 8

    run(main())


def test_two_builds_extract_each_source_once():
    async def main():
        extractor = Counting(lambda _: asyncio.sleep(0.03))
        graph = later(extractor=extractor)
        await save(graph, 12)
        builds = [g.insert.build_facts(at_once=2) for g in (graph, beside(graph, extractor=extractor))]
        done = await asyncio.gather(*builds)
        assert extractor.calls == 12 == sum(len(result.sources) for result in done)
        assert await graph.insert.waiting() == []

    run(main())


def test_the_claim_of_a_killed_build_ends(monkeypatch):
    async def main():
        graph = later(extractor=Counting())
        await save(graph, 3)
        dead = deque(await insert_module._ops.waiting_versions(graph.store, graph.namespace))
        claimed, _ = await graph.insert._claim(dead)
        assert claimed["source_id"] == "s0"
        until = claimed["facts_claimed_until"].replace("+00:00", "Z")
        for extractor in (graph.insert._c._extractor, None):
            again = await beside(graph, extractor=extractor).insert.build_facts()
            [stopped] = again.warnings
            assert (again.sources, stopped.code, stopped.source_id) == ([], "facts_claimed", "s0")
            assert f"until {until};" in stopped.message
        assert await states(graph) == dict.fromkeys(["s0", "s1", "s2"], "waiting")
        after = insert_module.now() + timedelta(minutes=11)
        monkeypatch.setattr(insert_module, "now", lambda: after)
        last = await graph.insert.build_facts()
        assert [s.source_id for s in last.sources] == ["s0", "s1", "s2"] and last.warnings == []

    run(main())


def test_two_builds_at_once_write_the_graph_of_one():
    async def main():
        found = []
        for builders in (1, 2):
            llm = SlowLLM(1)
            graph = later(llm=llm, schema=SCHEMA)
            await save(graph, 8)
            others = [beside(graph, llm=llm, schema=SCHEMA) for _ in range(builders)]
            done = await asyncio.gather(*(g.insert.build_facts(at_once=2) for g in others))
            assert sorted(s.source_id for result in done for s in result.sources) == [f"s{i}" for i in range(8)]
            assert [w.code for result in done for w in result.warnings].count("facts_claimed") == builders - 1
            found.append(await dump(graph))
        assert found[0] == found[1]
        assert {r.to_entity for r in (await graph.relations.list()).items} == {"project:atlas"}

    run(main())


def test_a_build_stops_at_a_source_another_build_took_over_or_tries_again(monkeypatch):
    async def main():
        async def fail(text):
            if text.startswith("Item 0"):
                raise ExtractionError("cannot read this one")

        graph = later(extractor=Counting(fail))
        await save(graph, 1)
        await graph.insert.build_facts()
        await save(graph, 3)
        rows = await insert_module._ops.waiting_versions(graph.store, graph.namespace)
        await graph.insert._claim(deque(row for row in rows if row["facts_state"] == "failed"))
        done = await graph.insert.build_facts()
        assert (done.sources, [w.source_id for w in done.warnings]) == ([], ["s0"])
        monkeypatch.setattr(insert_module, "_CLAIM_FOR", timedelta(0))
        slow = later()

        async def take_over(text):
            monkeypatch.setattr(insert_module, "_CLAIM_FOR", timedelta(minutes=10))
            rows = await insert_module._ops.waiting_versions(slow.store, slow.namespace)
            if text.startswith("Item 0"):
                await beside(slow, extractor=Counting()).insert._claim(deque(rows))

        await save(slow, 3)
        done = await beside(slow, extractor=Counting(take_over)).insert.build_facts(at_once=2)
        assert (done.sources, [w.source_id for w in done.warnings]) == ([], ["s0"])
        assert len(await states(slow)) == 3 and (await slow.relations.list()).items == []

    run(main())


def test_retry_failed_reaches_every_failed_source():
    async def main():
        broken = {"0", "1", "2", "3"}

        async def fail(text):
            if text.split()[1] in broken:
                raise ExtractionError("cannot read this one")

        graph = later(extractor=Counting(fail))
        await save(graph, 4)
        assert [w.code for w in (await graph.insert.build_facts()).warnings][-1] == "build_stopped"
        await graph.insert.build_facts()
        assert set((await states(graph)).values()) == {"failed"}
        broken.remove("3")
        done = await graph.insert.build_facts(retry_failed=True)
        assert [s.status for s in done.sources] == ["failed"] * 3 + ["added"]
        assert [w.code for w in done.warnings] == ["facts_failed"] * 3
        assert await states(graph) == dict.fromkeys(["s0", "s1", "s2"], "failed")

    run(main())


def test_a_build_that_lost_its_claim_writes_nothing(monkeypatch):
    monkeypatch.setattr(insert_module, "_CLAIM_FOR", timedelta(0))

    class Says:
        def __init__(self, name, before):
            self.name, self.before = name, before

        async def extract(self, document):
            await self.before()
            ends = [{"type": "Thing", "name": self.name}, {"type": "Thing", "name": "End"}]
            link = {"from_entity": f"thing:{self.name}", "type": "LEADS_TO", "to_entity": "thing:end"}
            return Extraction.model_validate({"entities": ends, "relations": [link]})

    async def main():
        claimed, slow_done, builds = asyncio.Event(), asyncio.Event(), []

        async def take_over():
            builds.append(asyncio.create_task(fast.insert.build_facts()))
            await claimed.wait()

        async def wait():
            claimed.set()
            await slow_done.wait()

        slow = later(extractor=Says("slow", take_over))
        fast = beside(slow, extractor=Says("fast", wait))
        await save(slow, 1)
        assert (await slow.insert.build_facts()).sources == [] and (await slow.relations.list()).items == []
        slow_done.set()
        assert len((await builds[0]).sources) == 1
        assert [r.from_entity for r in (await slow.relations.list()).items] == ["thing:fast"]

    run(main())


@pytest.mark.parametrize(("at_once", "calls"), [(1, 3), (8, 8)])
def test_failures_in_a_row_stop_the_build(at_once, calls):
    async def main():
        async def fail(_):
            await asyncio.sleep(0.01)
            raise ExtractionError("provider is down")

        extractor = Counting(fail)
        graph = later(extractor=extractor)
        await save(graph, 20)
        done = await graph.insert.build_facts(at_once=at_once)
        assert extractor.calls == calls
        assert [w.code for w in done.warnings] == ["facts_failed"] * 3 + ["build_stopped"]
        assert sorted((await states(graph)).values()) == ["failed"] * 3 + ["waiting"] * 17
        extractor.before = None
        assert len((await graph.insert.build_facts(at_once=at_once)).sources) == 17

    run(main())


@pytest.mark.parametrize("at_once", [1, 8])
def test_three_failures_with_nothing_left_to_build_are_no_stop(at_once):
    async def main():
        async def fail(_):
            raise ExtractionError("provider is down")

        graph = later(extractor=Counting(fail))
        await save(graph, 3)
        done = await graph.insert.build_facts(at_once=at_once)
        assert [w.code for w in done.warnings] == ["facts_failed"] * 3

    run(main())


def test_failures_apart_do_not_stop_the_build():
    async def main():
        async def fail(text):
            if int(text.split()[1]) % 3:
                raise ExtractionError("cannot read this one")

        graph = later(extractor=Counting(fail))
        await save(graph, 9)
        assert len((await graph.insert.build_facts(at_once=2)).sources) == 9
        with pytest.raises(ValidationError) as caught:
            await graph.insert.build_facts(at_once=0)
        assert caught.value.field == "at_once"

    run(main())
