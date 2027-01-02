import pytest
from helpers import cli, employment_graph, instant, mcp_session, run

from selfgraph import ValidationError

Q3 = {"valid_from": "2024-07-01", "valid_to": "2024-10-01"}


PRE_AS_OF_PLAIN = (
    "W251bGwsbnVsbCxudWxsLGZhbHNlLG51bGwsbnVsbCwib3ZlcmxhcHMiLCJyZWxhdGlvbjo3NDE2NDkwYjA3ZTQ5N2NiMGQ4NDQ5M2EiXQ=="
)


PRE_AS_OF_RANGE = (
    "W251bGwsbnVsbCxudWxsLGZhbHNlLCIyMDI0LTA3LTAxIiwiMjAyNC0xMC0wMSIsIm92ZXJsYXBzIiwicmVsYXRpb246YTRiNjk4OTY3ZmNl"
    "YjJjNzJjYzgxZjgzIl0="
)


def hired(person, company, when):
    return {
        "entities": [{"name": person, "type": "Person"}, {"name": company, "type": "Company"}],
        "relations": [
            {
                "from_entity": f"person:{person.lower()}",
                "type": "WORKS_AT",
                "to_entity": f"company:{company.lower()}",
                "event_time": when,
            }
        ],
    }


def staffed(prefix):
    g = employment_graph(prefix)
    for fact in (hired("Ann", "Acme", "2024-02-10"), hired("Bob", "Globex", "2024-08-05")):
        run(g.insert.facts(fact))
    run(g.insert.facts(hired("Cy", "Initech", "2024-11-20")))
    return g


def starts(g, **window):
    return sorted(r.from_entity for r in run(g.relations.list(**window)).items)


def test_preferences_match_a_range_and_decisions_and_passages_read_as_of_its_end():
    g = employment_graph("range")
    rel = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2024-02-01"))
    pref = run(g.preferences.create("person:ann", "employer", "company:acme", strength=0.5, event_time="2024-02-01"))
    run(g.preferences.update(pref.id, strength=0.9, event_time="2024-08-01"))
    run(g.decisions.create("Join Acme", steps=[rel.id], actor_entity="person:ann", event_time="2024-09-01"))
    run(g.insert.text("Ann joined Acme.", source_id="note", event_time="2024-09-01"))

    def read(**window):
        result = run(g.retrieve("Ann Acme joined", **window))
        sub, quoted = result.subgraph, "SOURCE | Ann joined Acme." in result.context.splitlines()
        return [p.strength for p in sub.preferences], [d.title for d in sub.decisions], quoted

    assert read(valid_from="2024-03-01", valid_to="2024-06-01") == ([0.5], [], False)
    assert read(valid_from="2024-07-01", valid_to="2024-08-15") == ([0.9], [], False)
    assert read(**Q3) == ([0.9], ["Join Acme"], True)
    assert read(**Q3, valid_mode="starts") == ([0.9], ["Join Acme"], True)
    assert read(valid_from="2024-03-01", valid_to="2024-06-01", valid_mode="starts") == ([], [], False)


def test_a_range_is_checked_on_every_surface(capsys):
    g = staffed("range")
    for bad, field, message in (
        ({"as_of": "2024-08-01", **Q3}, "as_of", "pass as_of or a valid_from and valid_to range, not both"),
        ({"valid_mode": "starts"}, "valid_mode", "valid_mode starts needs valid_from or valid_to"),
        ({"valid_from": "2024-10-01", "valid_to": "2024-07-01"}, "valid_to", "valid_from must be before valid_to"),
        ({"valid_from": "2024-10-01", "valid_to": "2024-10-01"}, "valid_to", "valid_from must be before valid_to"),
        ({**Q3, "valid_mode": "during"}, "valid_mode", "valid_mode must be overlaps or starts, got 'during'"),
        ({"valid_from": "soon"}, "valid_from", "invalid valid_from: 'soon' is not an ISO 8601"),
    ):
        for call in (
            lambda w: g.search("Acme", **w),
            lambda w: g.retrieve("Acme", **w),
            lambda w: g.neighbors("company:acme", **w),
        ):
            with pytest.raises(ValidationError, match=message) as err:
                run(call(bad))
            assert err.value.field == field
    with pytest.raises(ValidationError, match="valid_mode starts needs") as err:
        run(g.relations.list(valid_mode="starts"))
    with pytest.raises(ValidationError, match="unknown option 'valid_from' for relations.iterate"):
        g.relations.iterate(valid_from="2024-07-01")

    window = ["--valid-from", "2024-07-01", "--valid-to", "2024-10-01"]
    listed = cli(g, ["relation", "list", *window, "--valid-mode", "starts"], capsys)["items"]
    assert [r["from_entity"] for r in listed] == ["person:bob"]
    hits = cli(g, ["search", "Initech", "Globex", *window], capsys)["hits"]
    assert [h["id"] for h in hits] == ["company:globex"]
    walked = cli(g, ["neighbors", "company:acme", *window], capsys)["relations"]
    assert [r["from_entity"] for r in walked] == ["person:ann"]
    found = cli(g, ["retrieve", "Globex", *window, "--valid-mode", "starts"], capsys)["subgraph"]["relations"]
    assert [r["from_entity"] for r in found] == ["person:bob"]

    with mcp_session("range-mcp") as srv:
        for fact in (hired("Ann", "Acme", "2024-02-10"), hired("Bob", "Globex", "2024-08-05")):
            run(srv.insert_facts(fact))
        listed = run(srv.list_relations(**Q3, valid_mode="starts"))["items"]
        assert [r["from_entity"] for r in listed] == ["person:bob"]
        assert [h["id"] for h in run(srv.search("Acme", valid_to="2024-02-01"))["hits"]] == []
        walked = run(srv.neighbors("company:globex", **Q3))["relations"]
        assert [r["from_entity"] for r in walked] == ["person:bob"]
        found = run(srv.retrieve("Globex Acme", **Q3, valid_mode="starts", include_subgraph=True))
        assert [r["from_entity"] for r in found["subgraph"]["relations"]] == ["person:bob"]
        with pytest.raises(ValidationError, match="pass as_of or a valid_from and valid_to range"):
            run(srv.retrieve("Acme", as_of="2024-08-01", **Q3))


def test_include_invalidated_keeps_retired_relations_to_what_known_at_knew():
    g = employment_graph("list-retired-known-at", contradiction="supersede")
    before = instant()
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2024-01-01"))
    learned = instant()
    run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time="2024-08-01"))

    def held(**at):
        return [(r.to_entity, r.is_current) for r in run(g.relations.list(include_invalidated=True, **at)).items]

    assert held(known_at="2025-01-01") == []
    assert held(known_at=before) == []
    assert held(known_at=learned) == [("company:acme", True)]
    assert sorted(held()) == [("company:acme", False), ("company:globex", True)]
    assert run(g.relations.get(acme.id)) is None


def test_a_list_cursor_carries_as_of_and_known_at():
    g = staffed("list-as-of")
    first = run(g.relations.list(limit=1, as_of="2024-09-01"))
    rest = run(g.relations.list(limit=1, cursor=first.next_cursor, as_of="2024-09-01"))
    assert sorted(r.from_entity for r in [*first.items, *rest.items]) == ["person:ann", "person:bob"]
    for other in ({}, {"as_of": "2024-12-01"}, {"as_of": "2024-09-01", "known_at": "2024-09-01"}):
        with pytest.raises(ValidationError) as err:
            run(g.relations.list(limit=1, cursor=first.next_cursor, **other))
        assert err.value.code == "invalid_cursor"


def test_a_list_cursor_from_before_as_of_still_resumes():
    g = staffed("list-cursor-compat")
    assert run(g.relations.list(limit=1)).next_cursor == PRE_AS_OF_PLAIN
    rest = run(g.relations.list(limit=2, cursor=PRE_AS_OF_PLAIN)).items
    assert sorted(r.from_entity for r in rest) == ["person:ann", "person:bob"]
    window = {"valid_from": "2024-07-01", "valid_to": "2024-10-01"}
    assert run(g.relations.list(limit=1, **window)).next_cursor == PRE_AS_OF_RANGE
    assert [r.from_entity for r in run(g.relations.list(cursor=PRE_AS_OF_RANGE, **window)).items] == ["person:bob"]
    for at in ({"as_of": "2024-09-01"}, {"known_at": "2024-09-01"}):
        with pytest.raises(ValidationError) as err:
            run(g.relations.list(limit=1, cursor=PRE_AS_OF_PLAIN, **at))
        assert err.value.code == "invalid_cursor"
    timed = run(g.relations.list(limit=1, as_of="2024-12-01")).next_cursor
    with pytest.raises(ValidationError) as err:
        run(g.relations.list(limit=1, cursor=timed))
    assert err.value.code == "invalid_cursor"
