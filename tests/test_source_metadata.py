from datetime import datetime, timezone

import pytest
from helpers import cli, fresh_graph, mcp_session, run

from selfgraph import ValidationError


def company(name="labels"):
    g = fresh_graph(name)
    people = [{"type": "Person", "name": "Ann"}, {"type": "City", "name": "Lisbon"}, {"type": "Drink", "name": "Tea"}]
    moved = {"from_entity": "person:ann", "type": "LIVES_IN", "to_entity": "city:lisbon"}
    likes = {"subject_entity": "person:ann", "key": "drink", "value_entity": "drink:tea"}
    notes = [
        ("hr", "Ann moved to Lisbon.", {"team": "hr", "year": 2026}, {"entities": people[:2], "relations": [moved]}),
        ("bar", "Ann drinks tea.", {"team": "bar", "tags": ["food", "fun"]}, {"preferences": [likes]}),
        ("blog", "Ann lives in Lisbon and drinks tea.", {}, {"relations": [moved]}),
    ]
    run(g.insert.facts({"entities": people}))
    for source, text, metadata, facts in notes:
        run(g.insert.text(text, source_id=source, metadata=metadata, facts=facts))
    return g


def quoted(result):
    return sorted(r.source_id for r in result.context_records if r.kind == "passage")


@pytest.mark.parametrize("start", [{"query": "Ann Lisbon tea"}, {"entity_ids": ["person:ann"]}])
def test_retrieve_keeps_what_sources_with_the_metadata_support(start):
    g = company()
    query = start.get("query")
    options = {k: v for k, v in start.items() if k != "query"}
    hr = run(g.retrieve(query, source_metadata={"team": "hr"}, **options))
    assert quoted(hr) == ["hr"]
    assert [r.type for r in hr.subgraph.relations] == ["LIVES_IN"] and hr.subgraph.preferences == []
    bar = run(g.retrieve(query, source_metadata={"team": "bar"}, **options))
    assert quoted(bar) == ["bar"]
    assert bar.subgraph.relations == [] and [p.key for p in bar.subgraph.preferences] == ["drink"]
    assert quoted(run(g.retrieve(query, source_metadata={"team": "legal"}, **options))) == []


def test_source_metadata_matches_any_listed_value_and_every_key():
    g = company("values")

    def found(metadata, **options):
        hits = run(g.search("Ann", kinds=["passage"], source_metadata=metadata, **options)).hits
        return sorted(h.passage.source_id for h in hits)

    assert found({"team": ["hr", "bar"]}) == ["bar", "hr"]
    assert found({"team": ["hr", "bar"], "year": 2026}) == ["hr"]
    assert found({"year": 2026.0}) == ["hr"]
    assert found({"year": "2026"}) == [] and found({"team": None}) == []
    assert found({"tags": "fun"}) == ["bar"] and found({"tags": ["sad", "food"]}) == ["bar"]
    assert found({"team": ["hr", "bar"]}, source_ids=["bar", "blog"]) == ["bar"]
    run(g.insert.text("Ann signed.", source_id="flag", metadata={"ok": True}, facts={"entities": []}))
    assert found({"ok": True}) == ["flag"] and found({"ok": 1}) == []


def test_source_metadata_is_read_from_each_version_of_a_source():
    g = fresh_graph("versions")
    for text, team, name in (("Ann joined.", "hr", "Ann"), ("Bob joined.", "ops", "Bob")):
        facts = {"entities": [{"type": "Person", "name": name}]}
        run(g.insert.text(text, source_id="chat", metadata={"team": team}, facts=facts))
    hits = run(g.search("Ann Bob joined", source_metadata={"team": "ops"})).hits
    assert sorted(h.passage.text if h.passage else h.id for h in hits) == ["Bob joined.", "person:bob"]
    hits = run(g.search("Ann Bob joined", source_ids=["chat"], source_metadata={"team": "ops"})).hits
    assert sorted(h.passage.text if h.passage else h.id for h in hits) == ["Bob joined.", "person:bob"]


def test_source_metadata_reads_the_version_in_force_at_as_of():
    g = fresh_graph("relabel")
    facts = {"entities": [{"type": "Person", "name": "Ann"}]}
    run(g.insert.text("Ann is public.", source_id="doc", metadata={"level": "open"}, facts=facts))
    before = datetime.now(timezone.utc)
    secret = {"metadata": {"level": "closed"}, "facts": facts, "replace_source": True}
    run(g.insert.text("Ann is private.", source_id="doc", **secret))
    assert run(g.search("Ann", source_metadata={"level": "open"})).hits == []
    past = run(g.search("Ann", source_metadata={"level": "open"}, as_of=before)).hits
    assert sorted(h.passage.text if h.passage else h.id for h in past) == ["Ann is public.", "person:ann"]


def test_source_metadata_on_the_cli(capsys):
    g = company("cli")
    out = cli(g, ["search", "Ann", "--kind", "passage", "--source-metadata", "team=hr"], capsys)
    assert [h["passage"]["source_id"] for h in out["hits"]] == ["hr"]
    flags = ["--source-metadata", '{"team": ["hr", "bar"]}', "--source-metadata", "year=2026"]
    out = cli(g, ["retrieve", "Ann", *flags], capsys)
    assert {r["source_id"] for r in out["context_records"] if r["kind"] == "passage"} == {"hr"}


def test_source_metadata_on_the_mcp_server():
    pytest.importorskip("mcp")
    with mcp_session("labels") as srv:
        for team in ("hr", "bar"):
            run(srv.insert_text(f"Ann is in {team}.", source_id=team, metadata={"team": team}, facts={"entities": []}))
        out = run(srv.search("Ann", source_metadata={"team": "hr"}))
        assert [h["passage"]["source_id"] for h in out["hits"]] == ["hr"]
        assert "Ann is in bar." not in run(srv.retrieve("Ann", source_metadata={"team": "hr"}))["context"]


@pytest.mark.parametrize(
    ("given", "message"),
    [
        ({}, "source_metadata must name at least one key"),
        ({"team": []}, r"source_metadata\['team'\] must name at least one value"),
        (["team"], "source_metadata must be a mapping, got array"),
        ({" ": 1}, "source_metadata keys cannot be empty or whitespace"),
    ],
)
def test_source_metadata_rejects_a_filter_that_names_nothing(given, message):
    g = fresh_graph("bad")
    for read in (g.search, g.retrieve):
        with pytest.raises(ValidationError, match=message):
            run(read("Ann", source_metadata=given))
