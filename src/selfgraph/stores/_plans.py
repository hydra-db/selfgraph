from __future__ import annotations

from collections.abc import Callable, Mapping
from typing import Any

from ..protocols import StorePlan

_SIGNS = {
    **{"eq": "=", "ne": "<>", "lt": "<", "lte": "<=", "gt": ">", "gte": ">="},
    **{"in": "IN", "starts_with": "STARTS WITH"},
}


def render_plan(
    plan: StorePlan, scope: str, column: Callable[[str, str], str], ops: Mapping[str, str] | None = None
) -> tuple[str, str, str, dict[str, Any]]:
    """Render the clauses of a query plan that differ between engines only in their columns and operators.

    @param plan (StorePlan): the resolved plan.
    @param scope (str): the condition that keeps the read to a namespace.
    @param column (Callable[[str, str], str]): the store's expression for a field of a, b, or r.
    @param ops (Mapping[str, str] | None): a template, taking the column and the parameter, for each operator the
        store does not write as Cypher does.
    @return (tuple[str, str, str, dict[str, Any]]): the condition, the returned columns (c0, c1, ... selected and
        o0, o1, ... sorted on), the ORDER BY and LIMIT clauses, and the parameters.
    """
    ops = {op: f"{{}} {sign} {{}}" for op, sign in _SIGNS.items()} | dict(ops or {})
    where = [scope, *(ops[op].format(column(a, field), f"$p{i}") for i, (a, field, op, _) in enumerate(plan.where))]
    items = [f"{column(a, field)} AS c{i}" for i, (a, field) in enumerate(plan.select)]
    items += [f"{column(a, field)} AS o{i}" for i, (a, field, _) in enumerate(plan.order_by)]
    order = ", ".join(f"o{i} DESC" if down else f"o{i}" for i, (_, _, down) in enumerate(plan.order_by))
    params = {f"p{i}": value for i, (*_, value) in enumerate(plan.where)}
    return " AND ".join(where), ", ".join(items), f"ORDER BY {order} LIMIT {plan.limit}", params
