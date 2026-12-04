import pytest
from helpers import fresh_graph, run

from selfgraph import EntityInput, Extraction, ValidationError


@pytest.mark.parametrize(
    ("eid", "name", "expected_type", "expected_id"),
    [
        ("person:jane", "Jane", "person", "person:jane"),
        (" Person : Jane Doe ", "Jane Doe", "person", "person:jane-doe"),
        ("Company:Acme Inc.", "Acme Inc.", "company", "company:acme-inc."),
    ],
)
def test_entity_type_is_derived_from_semantic_id(eid, name, expected_type, expected_id):
    given = {"id": eid, "name": name}
    assert EntityInput.model_validate(given).type == expected_type
    assert Extraction.model_validate({"entities": [given]}).entities[0].type == expected_type
    assert given == {"id": eid, "name": name}
    graph = fresh_graph("id_type")
    entity = run(graph.insert.facts({"entities": [given]})).entities[0]
    assert (entity.id, entity.type, entity.name) == (expected_id, expected_type, name)
    explicit = run(graph.insert.facts({"entities": [{**given, "type": expected_type}]})).entities[0]
    assert explicit.id == entity.id
    with pytest.raises(ValidationError, match="does not match type"):
        run(graph.insert.facts({"entities": [{**given, "type": "Other"}]}))
    for bad in ("jane", ":jane", "person:"):
        with pytest.raises(ValidationError, match="type:name"):
            run(graph.insert.facts({"entities": [{"id": bad, "name": name}]}))
        with pytest.raises(ValidationError, match="type:name"):
            run(graph.insert.facts({"entities": [{"id": bad, "type": "Person", "name": name}]}))
    derived = run(graph.insert.facts({"entities": [{"type": "Person", "name": "Jane Doe"}]})).entities[0]
    assert derived.id == "person:jane-doe"
