import json
import re
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import pytest
from helpers import ANN_ACME_GLOBEX, WORKS_AT_SPEC, fresh_graph, run, works_at

from selfgraph import _serde
from selfgraph.testing import reset_clock

DAY = "2026-06-17"
CASES = json.loads((Path(__file__).parent / "fixtures" / "same_day_cases.json").read_text("utf-8"))
PEOPLE = [*ANN_ACME_GLOBEX, *({"type": "Company", "name": name} for name in ("Initech", "Umbrella"))]
MODES = {"warn": {}, "supersede": {"schema": WORKS_AT_SPEC, "contradiction": "supersede"}}


class Frozen(type):
    def __instancecheck__(cls, value):
        return isinstance(value, datetime)


def moment(text):
    return datetime.fromisoformat(f"2026-06-{text}:00+00:00")


@pytest.fixture
def clock(monkeypatch):
    class Clock(datetime, metaclass=Frozen):
        at = moment("17T10:00")

        @classmethod
        def now(cls, tz=None):
            return cls.at

    monkeypatch.setattr(_serde, "datetime", Clock)
    reset_clock()

    def turn(text, hours=0):
        Clock.at = moment(text) + timedelta(hours=hours)

    yield turn
    reset_clock()


def job(company):
    return {"entities": PEOPLE, "relations": [works_at(company)]}


def save(g, company, event_time=None, **options):
    name = company.rstrip("*")
    text = f"Ann {'works' if name == company else 'is back'} at {name}."
    given = {"source_id": "note", "replace_source": True, "facts": job(name.lower()), **options}
    return run(g.insert.text(text, event_time=event_time, **given))


def employers(g, **at):
    found = run(g.retrieve("Ann works at", **at))
    listed = found.subgraph.relations if at else run(g.relations.list(from_entity="person:ann")).items
    hits = run(g.search("Ann works at", kinds=["passage"], **at)).hits
    texts = ["\n".join(re.findall("^SOURCE \\| (.*)", found.context, re.M)), "\n".join(h.passage.text for h in hits)]
    named = [[r.to_entity.removeprefix("company:") for r in listed], *(re.findall(r"at (\w+)\.", t) for t in texts)]
    return [",".join(sorted(names)).lower() for names in named]


@pytest.mark.parametrize("mode", MODES)
def test_every_order_of_saves_gives_one_employer_at_a_time(clock, mode):
    for name, *items in CASES:
        g = fresh_graph("sameday", **MODES[mode])
        for item in items:
            if isinstance(item, str):
                company, time, *dated = item.split(" ")
                clock(time)
                result = run(g.sources.retire("note")) if company == "retire" else save(g, company, *dated)
                continue
            clock(time, hours=1)
            if item["now"] == company.rstrip("*").lower():
                assert [r.is_current for r in result.relations] == [True], name
            for key in item.keys() - MODES.keys():
                as_of, _, known = key.partition(" @ ")
                at = {} if key == "now" else {"as_of": moment(as_of), **({"known_at": moment(known)} if known else {})}
                assert employers(g, **at) == [item[key]] * 3, (name, key)
            if mode in item:
                assert [w.code for w in result.warnings] == item[mode], name


def test_a_fact_of_a_dated_version_keeps_the_date_given(clock):
    g = fresh_graph("sameday-date")
    first = save(g, "Acme")
    clock("17T15:00")
    second = save(g, "Globex", date(2026, 6, 17))
    assert (employers(g), second.source_diff.retired) == (["globex"] * 3, [first.relations[0].id])
    [globex] = run(g.relations.list(from_entity="person:ann")).items
    assert globex.event_time == datetime(2026, 6, 17, tzinfo=timezone.utc)


def test_facts_and_synced_texts_follow_the_same_rule(clock):
    g = fresh_graph("sameday-facts")
    run(g.insert.facts(job("acme"), source_id="note", replace_source=True))
    clock("17T15:00")
    run(g.insert.facts(job("globex"), source_id="note", replace_source=True, event_time=DAY))
    assert employers(g)[0] == "globex"
    clock("17T10:00")
    s = fresh_graph("sameday-sync")
    run(s.insert.sync({"note": "Ann works at Acme."}))
    clock("17T15:00")
    for status in ("updated", "unchanged"):
        result = run(s.insert.sync({"note": "Ann works at Globex."}, event_time={"note": DAY}))
        assert [(r.source_id, r.status) for r in result.sources] == [("note", status)]
        assert employers(s)[1] == "globex"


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
    clock("17T15:00")
    save(g, "Globex", DAY, facts=avoided)
    assert [p.stance for p in run(g.preferences.list("person:ann")).items] == ["disinterest"]
    assert [d.status for d in run(g.decisions.list()).items] == ["reversed"]
    clock("17T16:00")
    save(g, "Initech", DAY, facts={"entities": PEOPLE})
    assert run(g.preferences.list("person:ann")).items == []


def test_a_relation_another_source_states_keeps_its_time(clock):
    g = fresh_graph("sameday-other", **MODES["supersede"])
    save(g, "Acme", source_id="other")
    save(g, "Acme")
    clock("18T10:00")
    save(g, "Globex")
    clock("19T10:00")
    save(g, "Initech", DAY)
    assert employers(g, as_of=f"{DAY}T05:00:00Z")[0] == "initech"
    assert employers(g, as_of=f"{DAY}T12:00:00Z")[::2] == ["acme", "acme,initech"]


def test_a_warning_that_another_source_keeps_its_relation_stays(clock):
    g = fresh_graph("sameday-warning", **MODES["supersede"])
    save(g, "Acme", source_id="other")
    people = [*PEOPLE, {"type": "Person", "name": "Bo"}]
    save(g, "Acme", facts={"entities": people, "relations": [works_at("acme"), works_at("acme", person="bo")]})
    clock("17T15:00")
    second = save(g, "Globex", DAY)
    assert [w.code for w in second.warnings] == ["contradiction_out_of_order", "fact_retired_by_source"]
    assert employers(g)[0] == "acme"
    assert run(g.sources.get("note")).source_version == second.source_version
