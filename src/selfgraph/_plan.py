from __future__ import annotations

from typing import cast

from ._ops import _clean_text, _require_text, parse_time
from ._serde import to_iso
from .errors import ValidationError
from .ids import _canonical_id, normalize_rel_type, normalize_text, require_identifier, type_name
from .models import QueryPlan, key_hint
from .protocols import StorePlan
from .resources._common import page_limit
from .schema import Schema, entity_type_spellings, relation_type_forms

__all__ = ["resolve_plan"]

_FIELDS = {"node": ["id", "type", "name", "created_at", "updated_at"], "relation": ["id", "type", "created_at"]}


def _bound(var: str, aliases: dict[str, str], where: str) -> str:
    """Look up a declared variable. @param where (str): its location. @return (str): the store alias."""
    if var not in aliases:
        raise ValidationError(
            f"{where} uses undeclared variable {var!r} (declared: {', '.join(aliases)})",
            code="unbound_variable",
            field=where,
        )
    return aliases[var]


def _field(ref: str, aliases: dict[str, str], where: str) -> tuple[str, str]:
    """Resolve variable.field text. @param where (str): its location. @return (tuple[str, str]): the alias and field."""
    var, dot, name = ref.partition(".")
    if not dot:
        raise ValidationError(f"{where} must be variable.field, such as 'p.name', got {ref!r}", field=where)
    alias = _bound(var, aliases, where)
    kind = "relation" if alias == "r" else "node"
    if name not in _FIELDS[kind]:
        hint = key_hint(name, _FIELDS[kind], "fields")
        raise ValidationError(
            f"{where} names unknown {kind} field {name!r}{hint}", code="unsupported_plan", field=where
        )
    return alias, name


def _value(value: object, alias: str, name: str, op: str, where: str) -> str:
    """Check a filter value. @param where (str): its place in the plan. @return (str): the form the graph stores."""
    _require_text(where, value)
    text = cast(str, value)
    if op == "starts_with":
        return normalize_text(text)
    if name.endswith("_at"):
        return cast(str, to_iso(parse_time(text, where)))
    if name == "id":
        return text if alias == "r" else _canonical_id(text)
    return _clean_text(text)


def _aliases(plan: QueryPlan) -> dict[str, str]:
    """Check a plan's pattern. @return (dict[str, str]): each variable's store alias: a node a or b, the relation r."""
    shape = (len(plan.nodes), len(plan.relations))
    if shape not in ((1, 0), (2, 1)):
        raise ValidationError(
            "a query plan reads one node, or one relation between two nodes; "
            f"got nodes: {shape[0]}, relations: {shape[1]}",
            code="unsupported_plan",
        )
    names = [part.var for part in (*plan.nodes, *plan.relations)]
    for name in names:
        require_identifier(name, "query plan variable")
        if names.count(name) > 1:
            raise ValidationError(f"the query plan declares variable {name!r} twice")
    if not plan.relations:
        return {names[0]: "a"}
    relation, nodes = plan.relations[0], dict.fromkeys(names[:2], "a")
    _bound(relation.from_node, nodes, "relations[0].from_node")
    _bound(relation.to_node, nodes, "relations[0].to_node")
    if relation.from_node == relation.to_node:
        raise ValidationError("relations[0] must join two different nodes", code="unsupported_plan")
    return {relation.from_node: "a", relation.to_node: "b", relation.var: "r"}


def resolve_plan(plan: QueryPlan, schema: Schema | None) -> StorePlan:
    """Check a query plan and resolve its variables, types, and values to what a store reads.

    @param plan (QueryPlan): the plan.
    @param schema (Schema | None): the active schema, whose aliases a type also matches.
    @return (StorePlan): the resolved plan, sorted by id last so its order is total.
    """
    aliases = _aliases(plan)
    where: list[tuple[str, str, str, str | list[str]]] = []
    for i, node in enumerate(plan.nodes):
        if node.type is not None:
            _require_text(f"nodes[{i}].type", node.type)
            types = entity_type_spellings(_clean_text(node.type), schema)
            where.append((aliases[node.var], "type", "in", sorted(set(types))))
    for relation in plan.relations:
        if relation.type is not None:
            forms = relation_type_forms(normalize_rel_type(relation.type), schema)
            where.append(("r", "type", "in", sorted(forms)))
    for i, item in enumerate(plan.where):
        alias, name = _field(item.field, aliases, f"where[{i}].field")
        at, value = f"where[{i}].value", item.value
        if item.op != "in":
            where.append((alias, name, item.op, _value(value, alias, name, item.op, at)))
            continue
        if not isinstance(value, list) or not value:
            got = "an empty list" if isinstance(value, list) else type_name(value)
            raise ValidationError(f"{at} must be a non-empty list of strings for 'in', got {got}", field=at)
        where.append((alias, name, "in", [_value(v, alias, name, "in", f"{at}[{j}]") for j, v in enumerate(value)]))
    if not plan.select:
        raise ValidationError("select must name at least one field", field="select")
    select = [_field(ref, aliases, f"select[{i}]") for i, ref in enumerate(plan.select)]
    order = [(*_field(o.field, aliases, f"order_by[{i}].field"), o.descending) for i, o in enumerate(plan.order_by)]
    order.append(("r" if plan.relations else "a", "id", False))
    return StorePlan(bool(plan.relations), where, list(dict.fromkeys(select)), order, page_limit(plan.limit))
