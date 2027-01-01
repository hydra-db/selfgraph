import pytest
from helpers import fresh_graph, run

from selfgraph import ValidationError


def test_resolution_folds_whitespace_without_erasing_name_boundaries():
    entities = [
        {"id": "person:a", "type": "Person", "name": "Augusta King", "aliases": ["  ADA\u00a0\u2003Lovelace "]},
        {"id": "person:b", "type": "Person", "name": "AdaLovelace"},
        {"id": "person:c", "type": "Person", "name": "Ada Lovelace II"},
    ]
    g = fresh_graph("quality", resolver="exact")
    run(g.insert.facts({"entities": entities}))
    groups = run(g.maintenance.duplicate_entities(threshold=1))
    assert groups == []
    incoming = {"type": "Person", "name": "Ada  Lovelace"}
    result = run(g.insert.facts({"entities": [incoming]}, resolver="default"))
    assert [(m.survivor_id, m.reason) for m in result.merges] == [("person:a", "alias")]
    run(g.entities.unmerge(result.merges[0].id))
    assert run(g.maintenance.duplicate_entities(threshold=1)) == []
    run(g.entities.delete("person:ada-lovelace"))
    run(g.insert.facts({"entities": [incoming]}))
    assert [d.entities for d in run(g.maintenance.duplicate_entities(threshold=1))] == [
        ["person:a", "person:ada-lovelace"]
    ]
    assert run(g.entities.get("person:b")).name == "AdaLovelace"
    assert run(g.entities.get("person:c")).name == "Ada Lovelace II"


def test_resolution_rejects_conflicting_external_ids_despite_alias_or_shared_id():
    g = fresh_graph("quality", resolver="exact")
    run(
        g.insert.facts(
            {
                "entities": [
                    {
                        "id": "person:a",
                        "type": "Person",
                        "name": "Augusta King",
                        "aliases": ["Ada"],
                        "external_ids": {"crm": "A1", "registry": "42"},
                    }
                ]
            }
        )
    )
    for resolver in ("default", "fuzzy"):
        incoming = {"type": "Person", "name": "Ada", "external_ids": {"crm": "a1", "registry": "42"}}
        result = run(g.insert.facts({"entities": [incoming]}, resolver=resolver))
        assert result.merges == []
        assert run(g.maintenance.duplicate_entities()) == []
        run(g.entities.delete("person:ada"))
    incoming = {"type": "Person", "name": "Ada", "external_ids": {"crm": "A1", "registry": "42"}}
    result = run(g.insert.facts({"entities": [incoming]}, resolver="default"))
    assert [(m.survivor_id, m.reason) for m in result.merges] == [("person:a", "external_id")]
    run(g.entities.unmerge(result.merges[0].id))
    run(g.entities.delete("person:ada"))
    run(
        g.insert.facts(
            {
                "entities": [
                    {
                        "id": "person:z",
                        "type": "Person",
                        "name": "Ada Byron",
                        "aliases": ["Ada"],
                        "external_ids": {"crm": "a1", "registry": "42"},
                    }
                ]
            }
        )
    )
    incoming["external_ids"]["crm"] = "a1"
    result = run(g.insert.facts({"entities": [incoming]}, resolver="default"))
    assert [(m.survivor_id, m.reason) for m in result.merges] == [("person:z", "external_id")]


def test_resolution_rejects_a_lone_conflicting_external_id_without_an_agreeing_key():
    g = fresh_graph("quality", resolver="exact")
    run(
        g.insert.facts(
            {
                "entities": [
                    {
                        "id": "person:a",
                        "type": "Person",
                        "name": "Augusta King",
                        "aliases": ["Ada"],
                        "external_ids": {"crm": "A1"},
                    }
                ]
            }
        )
    )
    incoming = {"type": "Person", "name": "Ada", "external_ids": {"crm": "B2"}}
    result = run(g.insert.facts({"entities": [incoming]}, resolver="default"))
    assert result.merges == []
    assert run(g.entities.get("person:a")).external_ids == {"crm": "A1"}
    assert run(g.entities.get("person:ada")).external_ids == {"crm": "B2"}


def test_resolution_merges_on_a_missing_key_but_blocks_a_lone_conflict():
    g = fresh_graph("quality", resolver="exact")
    run(
        g.insert.facts(
            {
                "entities": [
                    {
                        "id": "person:a",
                        "type": "Person",
                        "name": "Augusta King",
                        "aliases": ["Ada"],
                        "external_ids": {"crm": "A1", "registry": "42"},
                    }
                ]
            }
        )
    )
    missing = {"type": "Person", "name": "Ada", "external_ids": {"handle": "ada"}}
    merged = run(g.insert.facts({"entities": [missing]}, resolver="default"))
    assert [(m.survivor_id, m.reason) for m in merged.merges] == [("person:a", "alias")]
    h = fresh_graph("quality", resolver="exact")
    run(
        h.insert.facts(
            {
                "entities": [
                    {
                        "id": "person:b",
                        "type": "Person",
                        "name": "Bertha King",
                        "aliases": ["Bo"],
                        "external_ids": {"crm": "A1", "registry": "42"},
                    }
                ]
            }
        )
    )
    conflict = {"type": "Person", "name": "Bo", "external_ids": {"crm": "B2"}}
    assert run(h.insert.facts({"entities": [conflict]}, resolver="default")).merges == []


def test_resolution_rejects_a_same_id_upsert_with_conflicting_external_ids():
    g = fresh_graph("quality", resolver="default")
    run(
        g.insert.facts(
            {"entities": [{"type": "Person", "name": "Robert", "external_ids": {"crm": "A", "registry": "42"}}]}
        )
    )
    with pytest.raises(ValidationError) as caught:
        run(
            g.insert.facts(
                {"entities": [{"type": "Person", "name": "Robert", "external_ids": {"crm": "B", "registry": "42"}}]}
            )
        )
    assert caught.value.code == "external_id_conflict"
    assert caught.value.field == "entities[0].external_ids.crm"
    assert run(g.entities.get("person:robert")).external_ids == {"crm": "A", "registry": "42"}


def test_resolution_rejects_a_batch_reuse_that_carries_a_conflicting_external_id():
    g = fresh_graph("quality", resolver="exact")
    run(
        g.insert.facts(
            {
                "entities": [
                    {
                        "id": "person:robert",
                        "type": "Person",
                        "name": "Robert",
                        "aliases": ["Bob"],
                        "external_ids": {"crm": "A"},
                    }
                ]
            }
        )
    )
    with pytest.raises(ValidationError) as caught:
        run(
            g.insert.facts(
                {
                    "entities": [
                        {"type": "Person", "name": "Bob"},
                        {"type": "Person", "name": "Bob", "external_ids": {"crm": "B"}},
                    ]
                },
                resolver="default",
            )
        )
    assert caught.value.code == "external_id_conflict"
    assert run(g.entities.get("person:robert")).external_ids == {"crm": "A"}
