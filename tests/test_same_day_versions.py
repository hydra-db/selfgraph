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
def test_only_the_date_alone_outranks_a_save_later_that_day(clock, mode):
    for event_time, current in ((f"{DAY}T09:00:00Z", "acme"), ("6h", "acme"), (DAY, "globex")):
        g = fresh_graph("sameday-time", **MODES[mode])
        clock(10)
        save(g, "Acme")
        clock(15)
        save(g, "Globex", event_time)
        assert employers(g) == only(current)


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


def test_the_day_of_an_undated_version_is_the_day_it_was_saved_not_the_day_of_the_call(clock):
    g = fresh_graph("sameday-next")
    clock(23, 50, 16)
    save(g, "Acme")
    clock(0, 10)
    save(g, "Globex", "2026-06-16")
    assert employers(g) == only("globex")


@pytest.mark.parametrize("mode", MODES)
def test_a_third_version_does_not_wait_for_one_a_date_replaced(clock, mode):
    for last in (f"{DAY}T09:00:00Z", f"{DAY}T12:00:00Z", None, DAY):
        g = fresh_graph("sameday-third", **MODES[mode])
        clock(10)
        save(g, "Acme")
        clock(15)
        save(g, "Globex", DAY)
        clock(18)
        save(g, "Initech", last)
        assert employers(g) == only("initech")
        save(g, "Umbrella", "2026-06-16")
        assert employers(g) == only("initech")


def test_a_time_given_for_the_first_version_outranks_the_date_alone(clock):
    for given, current in ((f"{DAY}T09:00:00Z", "acme"), (None, "globex")):
        g = fresh_graph("sameday-first")
        clock(10)
        save(g, "Acme", given)
        clock(15)
        save(g, "Globex", DAY)
        assert employers(g) == only(current)


def test_a_restored_version_counts_as_undated_unless_it_came_back_with_a_time(clock):
    for given, current in ((f"{DAY}T12:00:00Z", "acme"), (None, "initech")):
        g = fresh_graph("sameday-restored")
        clock(10)
        save(g, "Acme")
        clock(11)
        save(g, "Globex")
        clock(13)
        save(g, "Acme", given)
        clock(15)
        save(g, "Initech", DAY)
        assert employers(g) == only(current)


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
