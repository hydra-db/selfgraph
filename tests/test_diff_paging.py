import base64
import json

import pytest
from helpers import cli, create_entities, employment_graph, instant, mcp_session, run

from selfgraph import ValidationError
from selfgraph.runtime import to_jsonable


def _history(g):
    """Write a window holding every kind of change, some sharing a known time.

    @param g (SelfGraph): the graph.
    @return (tuple): the window's since and until.
    """
    start = instant()
    run(g.insert.facts({"entities": [{"type": "Tool", "name": "Anvil"}]}, source_id="doc"))
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    run(g.relations.certify(acme.id, by="alice"))
    run(g.relations.uncertify(acme.id))
    run(g.relations.create("person:ann", "WORKS_AT", "company:globex"))
    run(g.preferences.create("person:ann", "tool", "tool:anvil"))
    decision = run(g.decisions.create("Pick a tool", actor_entity="person:ann"))
    run(g.decisions.update(decision.id, summary="the anvil"))
    return start, instant()


def _pages(g, since, until=None, **options):
    """Read a diff page by page, passing until only on the first page.

    @param g (SelfGraph): the graph.
    @param since (datetime): the window start.
    @param until (datetime | None): the window end.
    @param options: entity and limit.
    @return (list[GraphDiff]): every page.
    """
    pages = [run(g.diff(since, until, **options))]
    while pages[-1].next_cursor is not None:
        pages.append(run(g.diff(since, cursor=pages[-1].next_cursor, **options)))
    return pages


def _changes(events):
    """The change kind, id, and revision of each timeline event.

    @param events (list[TimelineEvent]): the events.
    @return (list[tuple]): one tuple per event.
    """
    return [(e.change, e.record.id, getattr(e.record, "revision", 0)) for e in events]


def _ids(records):
    """The sorted ids and revisions of a list's records.

    @param records (Iterable): the records.
    @return (list[tuple]): the sorted (id, revision) pairs.
    """
    return sorted((r.id, getattr(r, "revision", 0)) for r in records)


@pytest.mark.parametrize("limit", [1, 2, 5])
def test_diff_pages_cover_every_change_once_in_timeline_order(limit):
    g = employment_graph("diff-paging", contradiction="supersede")
    start, end = _history(g)
    full = run(g.diff(start, end))
    pages = _pages(g, start, end, limit=limit)
    assert [len(p.timeline()) for p in pages[:-1]] == [limit] * (len(pages) - 1)
    assert 1 <= len(pages[-1].timeline()) <= limit and pages[-1].next_cursor is None
    assert [c for p in pages for c in _changes(p.timeline())] == _changes(full.timeline())
    assert all(p.since == start and p.until == end and p.limitation_codes == full.limitation_codes for p in pages)
    for name in full.model_dump(exclude={"since", "until", "limitations", "limitation_codes", "next_cursor"}):
        assert _ids(i for p in pages for i in getattr(p, name)) == _ids(getattr(full, name))
    assert run(g.diff(start, end, limit=1000)).model_dump() == full.model_dump()
    assert full.next_cursor is None


def test_diff_pages_one_entity_and_reject_foreign_and_malformed_cursors():
    g = employment_graph("diff-paging-entity", contradiction="supersede")
    start, end = _history(g)
    full = run(g.diff(start, end, entity="person:ann"))
    pages = _pages(g, start, end, entity="Person:Ann", limit=2)
    assert len(pages) > 1
    assert [c for p in pages for c in _changes(p.timeline())] == _changes(full.timeline())
    cursor = pages[0].next_cursor
    assert json.loads(base64.urlsafe_b64decode(cursor))[2] == "person:ann"
    later = instant()
    foreign = [
        {"since": start},
        {"since": start, "entity": "tool:anvil"},
        {"since": start, "until": later, "entity": "person:ann"},
        {"since": later, "entity": "person:ann"},
    ]
    for options in foreign:
        with pytest.raises(ValidationError, match="invalid cursor") as caught:
            run(g.diff(options.pop("since"), cursor=cursor, limit=2, **options))
        assert (caught.value.code, caught.value.field) == ("invalid_cursor", "cursor")
    position = json.loads(base64.urlsafe_b64decode(cursor))
    malformed = [
        "not base64!",
        base64.urlsafe_b64encode(b"12").decode(),
        base64.urlsafe_b64encode(b"[1,2]").decode(),
        base64.urlsafe_b64encode(json.dumps(position).encode()).decode(),
        base64.urlsafe_b64encode(json.dumps([*position[:4], "bogus", *position[5:]]).encode()).decode(),
    ]
    for bad in malformed:
        with pytest.raises(ValidationError, match="invalid cursor") as caught:
            run(g.diff(start, entity="person:ann", cursor=bad, limit=2))
        assert caught.value.code == "invalid_cursor"
    for limit, message in ((0, "limit must be >= 1"), (1001, "limit must be <= 1000"), (1.5, "limit must be")):
        with pytest.raises(ValidationError, match=message):
            run(g.diff(start, end, limit=limit))
    rest = run(g.diff(start, entity="person:ann", cursor=cursor))
    assert rest.next_cursor is None
    assert _changes(rest.timeline()) == _changes(full.timeline())[2:]


def test_diff_paging_on_the_cli_and_mcp(capsys):
    from selfgraph.cli import build_parser, dispatch

    with mcp_session("mcp-diff-paging") as server:
        g = run(server._graph_handle())
        start = instant()
        create_entities(g, "Person:Ann", "Tool:Anvil", "Tool:Hammer")
        end = instant()
        flags = ["diff", "--since", start.isoformat(), "--until", end.isoformat(), "--limit", "2"]
        first = run(g.diff(start, end, limit=2))
        assert cli(g, [*flags, "--json"], capsys) == to_jsonable(first)
        second = cli(g, ["diff", "--since", start.isoformat(), "--cursor", first.next_cursor, "--json"], capsys)
        assert [e["id"] for e in second["entities_created"]] == ["tool:hammer"]
        assert second["next_cursor"] is None
        view = cli(g, [*flags, "--timeline", "--json"], capsys)
        assert [e["record"]["id"] for e in view["events"]] == ["person:ann", "tool:anvil"]
        assert view["next_cursor"] == first.next_cursor
        run(dispatch(g, build_parser().parse_args([*flags, "--timeline"])))
        assert capsys.readouterr().out.splitlines()[-1] == f"Next cursor: {first.next_cursor}"
        run(dispatch(g, build_parser().parse_args(flags)))
        assert capsys.readouterr().out.splitlines()[-1] == f"Next cursor: {first.next_cursor}"
        shown = run(server.graph_diff(start.isoformat(), end.isoformat(), limit=2))
        assert shown == to_jsonable(first)
        events = run(server.graph_diff(start.isoformat(), cursor=first.next_cursor, limit=2, timeline=True))
        assert [e["record"]["id"] for e in events["events"]] == ["tool:hammer"]
        assert events["next_cursor"] is None
        with pytest.raises(ValidationError, match="invalid cursor"):
            run(server.graph_diff(end.isoformat(), cursor=first.next_cursor))
