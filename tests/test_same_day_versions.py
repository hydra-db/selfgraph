from datetime import date, datetime, timezone

import pytest
from helpers import ANN_ACME_GLOBEX, WORKS_AT_SPEC, fresh_graph, run, works_at

from selfgraph import _serde
from selfgraph.testing import reset_clock

DAY = "2026-06-17"
PEOPLE = [*ANN_ACME_GLOBEX, *({"type": "Company", "name": name} for name in ("Initech", "Umbrella"))]
MODES = {"warn": {}, "supersede": {"schema": WORKS_AT_SPEC, "contradiction": "supersede"}}


class Frozen(type):
    def __instancecheck__(cls, value):
        return isinstance(value, datetime)


@pytest.fixture
def clock(monkeypatch):
    class Clock(datetime, metaclass=Frozen):
        at = datetime(2026, 6, 17, 10, tzinfo=timezone.utc)

        @classmethod
        def now(cls, tz=None):
            return cls.at

    monkeypatch.setattr(_serde, "datetime", Clock)
    reset_clock()

    def turn(hour, minute=0, day=17):
        Clock.at = datetime(2026, 6, day, hour, minute, tzinfo=timezone.utc)

    yield turn
    reset_clock()


def job(company):
    return {"entities": PEOPLE, "relations": [works_at(company)]}


def save(g, company, event_time=None, **options):
    text = f"Ann works at {company}."
    given = {"source_id": "note", "replace_source": True, "facts": job(company.lower()), **options}
    return run(g.insert.text(text, event_time=event_time, **given))


def tell(g, clock, steps):
    for company, day, hour, event_time in steps:
        clock(hour, day=day)
        save(g, company, event_time)


def employers(g, **at):
    """List who Ann works for: by the current relations, by the graph lines of retrieve, and by the text it quotes.

    @param g (SelfGraph): the graph.
    @param at (Any): the as_of and known_at of the read.
    @return (tuple[list[str], list[str]]): the companies of the relations read, and of the quoted sentences.
    """
    found = run(g.retrieve("Ann works at", **at))
    quoted = [line for line in found.context.splitlines() if line.startswith("SOURCE | ")]
    listed = found.subgraph.relations if at else run(g.relations.list(from_entity="person:ann")).items
    return sorted(r.to_entity.removeprefix("company:") for r in listed), sorted(
        line.removeprefix("SOURCE | Ann works at ").removesuffix(".").lower() for line in quoted
    )


def passages(g, **at):
    hits = run(g.search("Ann works at", kinds=["passage"], **at)).hits
    return sorted(hit.passage.text.removeprefix("Ann works at ").removesuffix(".").lower() for hit in hits)


def only(company):
    return [company], [company]


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("today", [DAY, date(2026, 6, 17), f"{DAY}T00:00:00Z"], ids=["text", "date", "midnight"])
def test_a_version_dated_the_day_an_undated_one_was_saved_replaces_it(clock, mode, today):
    g = fresh_graph("sameday", **MODES[mode])
    first = save(g, "Acme")
    clock(15)
    second = save(g, "Globex", today)
    assert employers(g) == only("globex")
    assert [w.code for w in second.warnings] == ["fact_retired_by_source"]
    assert second.source_diff.retired == [first.relations[0].id]
    [globex] = run(g.relations.list(from_entity="person:ann")).items
    assert globex.event_time == datetime(2026, 6, 17, tzinfo=timezone.utc)
    clock(20)
    assert employers(g, as_of=f"{DAY}T05:00:00Z") == employers(g, as_of=f"{DAY}T12:00:00Z") == only("globex")
    assert employers(g, as_of="2026-06-16T12:00:00Z") == ([], [])
    assert employers(g, known_at=f"{DAY}T12:00:00Z") == only("acme")
    assert employers(g, known_at=f"{DAY}T16:00:00Z") == only("globex")


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize(
    "older",
    [
        "2026-06-16",
        "2026-05-17",
        "2026-05",
        "2025",
        "2026-06",
        "2026",
        "1d",
        f"{DAY}T00:00:00+05:30",
    ],
)
def test_a_version_dated_before_the_undated_one_stays_history(clock, mode, older):
    g = fresh_graph("sameday-older", **MODES[mode])
    save(g, "Acme")
    clock(15)
    backfill = save(g, "Globex", older)
    assert employers(g) == only("acme")
    late = [] if mode == "warn" else ["contradiction_out_of_order"]
    assert [w.code for w in backfill.warnings] == late
    assert employers(g, as_of=f"{DAY}T09:30:00Z") == only("globex")
    save(g, "Initech", DAY)
    assert employers(g) == only("initech")


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize("again", [(18, 0, 17), (0, 1, 18)], ids=["same-day", "after-midnight"])
def test_a_retry_of_a_version_dated_that_day_changes_nothing(clock, mode, again):
    g = fresh_graph("sameday-retry", **MODES[mode])
    save(g, "Acme")
    clock(23, 59)
    save(g, "Globex", DAY)
    clock(*again)
    retry = save(g, "Globex", DAY)
    assert (employers(g), retry.warnings, retry.source_diff.retired) == (only("globex"), [], [])


@pytest.mark.parametrize("mode", MODES)
@pytest.mark.parametrize(
    "steps",
    [
        [("Acme", 17, 10, None), ("Globex", 18, 10, None)],
        [("Acme", 17, 10, None), ("Umbrella", 17, 14, None), ("Globex", 18, 10, None)],
        [("Acme", 17, 10, None), ("Globex", 18, 10, "2026-06-18")],
        [("Umbrella", 17, 9, "2020-01-01"), ("Acme", 17, 10, None), ("Globex", 18, 10, None)],
        [("Acme", 17, 10, None), ("Globex", 17, 14, None)],
        [("Acme", 17, 10, "2020-01-01"), ("Globex", 17, 14, None)],
    ],
    ids=["one-undated", "two-undated", "dated-after", "dated-before", "nothing-later", "nothing-later-dated"],
)
def test_a_dated_version_is_the_only_one_read_from_its_start_to_the_next(clock, mode, steps):
    g = fresh_graph("sameday-between", **MODES[mode])
    tell(g, clock, [*steps, ("Initech", 19, 10, DAY)])
    clock(12, day=19)
    assert employers(g) == only("globex" if steps[-1][1] == 18 else "initech")
    for time in ("00:00", "09:30", "12:00", "15:00", "23:59"):
        at = f"{DAY}T{time}:00Z"
        assert (employers(g, as_of=at), passages(g, as_of=at)) == (only("initech"), ["initech"])
    before = "2026-06-18T20:00:00Z"
    assert employers(g, as_of=f"{DAY}T12:00:00Z", known_at=before) == only("acme")
    assert employers(g, as_of="2026-06-18T12:00:00Z", known_at=before) == only("globex")


@pytest.mark.parametrize("mode", MODES)
def test_the_order_of_versions_saved_or_dated_on_one_day(clock, mode):
    acme, globex = ("Acme", 17, 10, None), ("Globex", 17, 15, DAY)
    back = [acme, ("Globex", 17, 11, None)]
    cases = [
        ([("Acme", 17, 10, f"{DAY}T09:00:00Z"), globex], "acme"),
        ([acme, ("Globex", 17, 15, f"{DAY}T09:00:00Z")], "acme"),
        ([acme, ("Globex", 17, 15, "6h")], "acme"),
        ([("Acme", 16, 23, None), ("Globex", 17, 1, "2026-06-16")], "globex"),
        *(
            ([acme, globex, ("Initech", 17, 18, last), ("Umbrella", 17, 19, "2026-06-16")], "initech")
            for last in (f"{DAY}T09:00:00Z", f"{DAY}T12:00:00Z", None, DAY)
        ),
        ([*back, ("Acme", 17, 13, None), ("Initech", 17, 15, DAY)], "initech"),
        ([*back, ("Acme", 17, 13, f"{DAY}T12:00:00Z"), ("Initech", 17, 15, DAY)], "acme"),
    ]
    for steps, current in cases:
        g = fresh_graph("sameday-order", **MODES[mode])
        tell(g, clock, steps)
        assert employers(g) == only(current), steps


def test_a_version_dated_the_day_its_source_was_retired_is_current(clock):
    g = fresh_graph("sameday-retired")
    save(g, "Acme")
    clock(12)
    run(g.sources.retire("note"))
    clock(15)
    save(g, "Globex", DAY)
    assert employers(g) == only("globex")


def test_facts_and_synced_texts_follow_the_same_rule(clock):
    g = fresh_graph("sameday-facts")
    run(g.insert.facts(job("acme"), source_id="note", replace_source=True))
    clock(15)
    run(g.insert.facts(job("globex"), source_id="note", replace_source=True, event_time=DAY))
    assert employers(g)[0] == ["globex"]
    clock(10)
    s = fresh_graph("sameday-sync")
    run(s.insert.sync({"note": "Ann works at Acme."}))
    clock(15)
    for status in ("updated", "unchanged"):
        result = run(s.insert.sync({"note": "Ann works at Globex."}, event_time={"note": DAY}))
        assert [(r.source_id, r.status) for r in result.sources] == [("note", status)]
        assert employers(s)[1] == ["globex"]


def test_preferences_and_decisions_follow_the_same_rule(clock):
    g = fresh_graph("sameday-pref")
    likes = {"subject_entity": "person:ann", "key": "employer", "value_entity": "company:acme"}
    stated = {
        "entities": PEOPLE,
        "preferences": [{**likes, "stance": "preference"}],
        "decisions": [{"title": "Join Acme", "actor_entity": "person:ann"}],
    }
    avoided = {"entities": PEOPLE, "preferences": [{**likes, "stance": "disinterest"}]}
    save(g, "Acme", facts=stated)
    clock(15)
    save(g, "Globex", DAY, facts=avoided)
    assert [p.stance for p in run(g.preferences.list("person:ann")).items] == ["disinterest"]
    assert [d.status for d in run(g.decisions.list()).items] == ["reversed"]
    clock(16)
    save(g, "Initech", DAY, facts={"entities": PEOPLE})
    assert run(g.preferences.list("person:ann")).items == []


def test_a_relation_another_source_states_keeps_its_time(clock):
    g = fresh_graph("sameday-other", **MODES["supersede"])
    save(g, "Acme", source_id="other")
    save(g, "Acme")
    clock(10, day=18)
    save(g, "Globex")
    clock(10, day=19)
    save(g, "Initech", DAY)
    assert employers(g, as_of=f"{DAY}T05:00:00Z")[0] == ["initech"]
    assert employers(g, as_of=f"{DAY}T12:00:00Z")[0] == ["acme"]
    assert passages(g, as_of=f"{DAY}T12:00:00Z") == ["acme", "initech"]


def test_a_warning_that_another_source_keeps_its_relation_stays(clock):
    g = fresh_graph("sameday-warning", **MODES["supersede"])
    save(g, "Acme", source_id="other")
    people = [*PEOPLE, {"type": "Person", "name": "Bo"}]
    save(g, "Acme", facts={"entities": people, "relations": [works_at("acme"), works_at("acme", person="bo")]})
    clock(15)
    second = save(g, "Globex", DAY)
    assert [w.code for w in second.warnings] == ["contradiction_out_of_order", "fact_retired_by_source"]
    assert employers(g)[0] == ["acme"]
    assert run(g.sources.get("note")).source_version == second.source_version
