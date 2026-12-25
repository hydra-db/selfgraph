import re
from collections.abc import Mapping
from typing import Literal

from ._ops import _clean_text, _require_json_mapping
from .errors import ValidationError
from .ids import normalize_rel_type
from .models import JsonValue
from .schema import PropertySpec, Schema, _check_properties, _entity_index, _property_specs, as_schema

__all__ = ["generate_schema_types", "check_generated_properties"]

_TYPES = {
    "string": "str",
    "integer": "int",
    "float": "float",
    "boolean": "bool",
    "datetime": "str",
    "json": "str | int | float | bool | list[JsonValue] | dict[str, JsonValue]",
}
_RESERVED = {
    "Entity",
    "Exclude",
    "False",
    "JsonValue",
    "Literal",
    "None",
    "NotRequired",
    "Promise",
    "PropertySpec",
    "Record",
    "Relation",
    "SelfGraph",
    "True",
    "TypedDict",
}


def check_generated_properties(
    kind: Literal["entity", "relation"],
    ref: str,
    properties: Mapping[str, object],
    specs: list[PropertySpec],
) -> dict[str, JsonValue]:
    """Validate generated model properties and convert whole numbers declared as integers to int.

    @param kind (str): the record kind.
    @param ref (str): the record ID or type being created.
    @param properties (Mapping[str, object]): the properties to validate.
    @param specs (list[PropertySpec]): the generated property declarations.
    @return (dict): the validated properties.
    """
    checked = _require_json_mapping("properties", properties) or {}
    warnings = _check_properties(kind, ref, checked, specs)
    if warnings:
        raise ValidationError("; ".join(warning.message for warning in warnings), code="schema_violation")
    return checked


def _symbol(name: str, used: set[str]) -> str:
    """Allocate a Python model name and reserve its property type.

    @param name (str): the declared schema type name.
    @param used (set[str]): the names already reserved in the generated module.
    @return (str): the generated model name.
    """
    base = "".join(
        word.capitalize() if word.isupper() else word[0].upper() + word[1:]
        for word in re.findall(r"[A-Za-z0-9]+", name)
    )
    if not base or base[0].isdigit():
        base = f"Type{base}"
    symbol, suffix = base, 2
    while symbol in used or f"{symbol}Properties" in used:
        symbol = f"{base}{suffix}"
        suffix += 1
    used.update((symbol, f"{symbol}Properties"))
    return symbol


def _rules(spec: PropertySpec) -> str:
    """Render the value rules a property declares as PropertySpec arguments.

    @param spec (PropertySpec): the property.
    @return (str): each set rule after a comma, or "".
    """
    rules = spec.model_dump(include={"enum", "minimum", "maximum", "pattern"}, exclude_none=True)
    return "".join(f", {name}={value!r}" for name, value in rules.items())


def _render(symbol: str, name: str, kind: Literal["entity", "relation"], specs: list[PropertySpec]) -> str:
    """Render one model and its typed access methods.

    @param symbol (str): the generated model name.
    @param name (str): the stored schema type.
    @param kind (str): the record kind.
    @param specs (list[PropertySpec]): the effective property declarations.
    @return (str): the Python source for the model.
    """
    props = f"{symbol}Properties"
    fields = []
    for spec in specs:
        annotation = _TYPES[spec.type]
        if not spec.required:
            annotation = f"NotRequired[{annotation} | None]"
        fields.append(f"    {spec.name!r}: {annotation},")
    fields_literal = "{\n" + "\n".join(fields) + "\n}" if fields else "{}"
    declarations = [
        f"    PropertySpec(name={spec.name!r}, type={spec.type!r}, required={spec.required}{_rules(spec)}),"
        for spec in specs
    ]
    property_specs = "[\n" + "\n".join(declarations) + "\n]" if declarations else "[]"
    entity = kind == "entity"
    resource, record = ("entities", "Entity") if entity else ("relations", "Relation")
    identity = "    name: str" if entity else "    from_entity: str\n    to_entity: str"
    arguments = "name: str" if entity else "from_entity: str, to_entity: str"
    create_args = f"name, {name!r}" if entity else f"from_entity, {name!r}, to_entity"
    read_args = "value.name" if entity else "value.from_entity, value.to_entity"
    return f"""{props} = TypedDict({props!r}, {fields_literal})
_{symbol}_specs: list[PropertySpec] = {property_specs}


@dataclass
class {symbol}:
    id: str
    type: Literal[{name!r}]
{identity}
    properties: {props}

    @staticmethod
    async def create(graph: SelfGraph, {arguments}, properties: {props}) -> {record}:
        checked = check_generated_properties({kind!r}, {name!r}, properties, _{symbol}_specs)
        return await graph.{resource}.create({create_args}, properties=checked)

    @staticmethod
    async def get(graph: SelfGraph, id: str) -> "{symbol} | None":
        value = await graph.{resource}.get(id)
        if value is None or value.type != {name!r}:
            return None
        checked = check_generated_properties({kind!r}, id, value.properties, _{symbol}_specs)
        return {symbol}(value.id, {name!r}, {read_args}, cast({props}, checked))"""


def generate_schema_types(schema: Schema | Mapping) -> str:
    """Generate an importable Python module from a declared schema.

    @param schema (Schema | Mapping): the schema or its JSON mapping.
    @return (str): the Python source, with a trailing newline.
    """
    parsed = as_schema(schema)
    if parsed is None:
        raise ValidationError("schema codegen needs a schema", code="schema_required", field="schema")
    index = _entity_index(parsed)
    used = _RESERVED.copy()
    models = [
        _render(_symbol(entity.name, used), _clean_text(entity.name), "entity", _property_specs(entity, index))
        for entity in parsed.entities
    ]
    models.extend(
        _render(_symbol(relation.type, used), normalize_rel_type(relation.type), "relation", relation.properties)
        for relation in parsed.relations
    )
    header = (
        "from dataclasses import dataclass\n"
        "from typing import Literal, cast\n\n"
        "from typing_extensions import NotRequired, TypedDict\n\n"
        "from selfgraph import PropertySpec, SelfGraph\n"
        "from selfgraph.models import Entity, JsonValue, Relation\n"
        "from selfgraph.schema_codegen import check_generated_properties"
    )
    return "\n\n\n".join([header, *models]) + "\n" if models else "__all__ = []\n"
