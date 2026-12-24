import io
import json
import sys
from importlib.util import module_from_spec, spec_from_file_location

import pytest
from helpers import fresh_graph, run

import selfgraph.cli as cli
from selfgraph import Schema, ValidationError
from selfgraph.schema_codegen import generate_schema_types

SCHEMA = {
    "entities": [{"name": "Person", "properties": [{"name": "age", "type": "integer", "required": True}]}],
    "relations": [{"type": "knows", "properties": [{"name": "since-date", "type": "datetime"}]}],
}


def test_schema_codegen_cli_golden(tmp_path, capsys, monkeypatch):
    def no_connection(*args, **kwargs):
        pytest.fail("code generation opened a store")

    monkeypatch.setattr(cli, "build_graph", no_connection)
    path = tmp_path / "schema.json"
    path.write_text(json.dumps(SCHEMA))
    for source in (str(path), "-"):
        monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps(SCHEMA)))
        assert cli.main(["schema", "codegen", source]) == 0
        assert capsys.readouterr().out == GOLDEN
    assert generate_schema_types(Schema.model_validate(SCHEMA)) == GOLDEN


def test_generated_models_roundtrip(tmp_path, monkeypatch):
    schema = {
        "entities": [
            {"name": "Being", "properties": [{"name": "age", "type": "integer", "required": True}]},
            {"name": "Person", "parent": "Being", "properties": [{"name": "size", "enum": ["s", "l"]}]},
            {"name": "Person Properties", "properties": [{"name": "metadata", "type": "json"}]},
        ],
        "relations": [{"type": "person", "properties": [{"name": "since-date", "type": "datetime", "required": True}]}],
    }
    path = tmp_path / "generated.py"
    path.write_text(generate_schema_types(schema))
    spec = spec_from_file_location("generated", path)
    generated = module_from_spec(spec)
    monkeypatch.setitem(sys.modules, "generated", generated)
    spec.loader.exec_module(generated)
    person = generated.Person
    knows = generated.Person2
    assert person.__annotations__["properties"].__required_keys__ == {"age"}
    assert generated.PersonProperties2.__annotations__["properties"].__optional_keys__ == {"metadata"}

    async def exercise(graph):
        with pytest.raises(ValidationError, match="missing required property 'age'") as rejected:
            await person.create(graph, "Rejected", {})
        assert rejected.value.code == "schema_violation"
        assert await graph.entities.get("person:rejected") is None
        with pytest.raises(ValidationError, match=r"'size' should be one of \['s', 'l'\]"):
            await person.create(graph, "Rejected", {"age": 1, "size": "m"})
        ada = await person.create(graph, "Ada", {"age": 42})
        bea = await graph.entities.create("Bea", "Person", properties={"age": 37.0})
        assert (await person.get(graph, ada.id)).properties == {"age": 42}
        assert type((await person.get(graph, bea.id)).properties["age"]) is int
        assert await person.get(graph, "person:missing") is None
        parent = await graph.entities.create("Parent", "Being", properties={"age": 70})
        assert await person.get(graph, parent.id) is None
        legacy = await graph.entities.create("Legacy", "Person")
        with pytest.raises(ValidationError, match="missing required property 'age'"):
            await person.get(graph, legacy.id)
        with pytest.raises(ValidationError, match="should be datetime"):
            await knows.create(graph, ada.id, bea.id, {"since-date": "invalid"})
        edge = await knows.create(graph, ada.id, bea.id, {"since-date": "2024-05-01"})
        assert (await knows.get(graph, edge.id)).properties == {"since-date": "2024-05-01"}

    run(exercise(fresh_graph("codegen", schema=schema, schema_mode="off")))


GOLDEN = """from dataclasses import dataclass
from typing import Literal, cast

from typing_extensions import NotRequired, TypedDict

from selfgraph import PropertySpec, SelfGraph
from selfgraph.models import Entity, JsonValue, Relation
from selfgraph.schema_codegen import check_generated_properties


PersonProperties = TypedDict('PersonProperties', {
    'age': int,
})
_Person_specs: list[PropertySpec] = [
    PropertySpec(name='age', type='integer', required=True),
]


@dataclass
class Person:
    id: str
    type: Literal['Person']
    name: str
    properties: PersonProperties

    @staticmethod
    async def create(graph: SelfGraph, name: str, properties: PersonProperties) -> Entity:
        checked = check_generated_properties('entity', 'Person', properties, _Person_specs)
        return await graph.entities.create(name, 'Person', properties=checked)

    @staticmethod
    async def get(graph: SelfGraph, id: str) -> "Person | None":
        value = await graph.entities.get(id)
        if value is None or value.type != 'Person':
            return None
        checked = check_generated_properties('entity', id, value.properties, _Person_specs)
        return Person(value.id, 'Person', value.name, cast(PersonProperties, checked))


KnowsProperties = TypedDict('KnowsProperties', {
    'since-date': NotRequired[str | None],
})
_Knows_specs: list[PropertySpec] = [
    PropertySpec(name='since-date', type='datetime', required=False),
]


@dataclass
class Knows:
    id: str
    type: Literal['KNOWS']
    from_entity: str
    to_entity: str
    properties: KnowsProperties

    @staticmethod
    async def create(graph: SelfGraph, from_entity: str, to_entity: str, properties: KnowsProperties) -> Relation:
        checked = check_generated_properties('relation', 'KNOWS', properties, _Knows_specs)
        return await graph.relations.create(from_entity, 'KNOWS', to_entity, properties=checked)

    @staticmethod
    async def get(graph: SelfGraph, id: str) -> "Knows | None":
        value = await graph.relations.get(id)
        if value is None or value.type != 'KNOWS':
            return None
        checked = check_generated_properties('relation', id, value.properties, _Knows_specs)
        return Knows(value.id, 'KNOWS', value.from_entity, value.to_entity, cast(KnowsProperties, checked))
"""
