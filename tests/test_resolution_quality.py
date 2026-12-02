from helpers import fresh_graph, run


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
