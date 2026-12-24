import type { Props, StorePlan } from "../protocols.js";

export type PlanOps = Record<string, (column: string, param: string) => string>;

const SIGNS: Record<string, string> = {
  ...{ eq: "=", ne: "<>", lt: "<", lte: "<=", gt: ">", gte: ">=" },
  ...{ in: "IN", starts_with: "STARTS WITH" },
};

/**
 * Render the clauses of a query plan that differ between engines only in their columns and operators.
 *
 * @param plan (StorePlan): the resolved plan.
 * @param scope (string): the condition that keeps the read to a namespace.
 * @param column ((alias: string, field: string) => string): the store's expression for a field of a, b, or r.
 * @param ops (PlanOps): the text, from the column and the parameter, for each operator the store does not write as Cypher does.
 * @return ([string, string, string, Props]): the condition, the returned columns (c0, c1, ... selected and o0, o1, ... sorted on), the ORDER BY and LIMIT clauses, and the parameters.
 */
export function renderPlan(
  plan: StorePlan,
  scope: string,
  column: (alias: string, field: string) => string,
  ops: PlanOps = {},
): [string, string, string, Props] {
  const where = plan.where.map(([alias, field, op], i) => {
    const text = column(alias, field);
    return ops[op]?.(text, `$p${i}`) ?? `${text} ${SIGNS[op]} $p${i}`;
  });
  const items = [
    ...plan.select.map(([alias, field], i) => `${column(alias, field)} AS c${i}`),
    ...plan.order_by.map(([alias, field], i) => `${column(alias, field)} AS o${i}`),
  ];
  const order = plan.order_by.map(([, , descending], i) => (descending ? `o${i} DESC` : `o${i}`));
  const params = Object.fromEntries(plan.where.map(([, , , value], i) => [`p${i}`, value]));
  return [
    [scope, ...where].join(" AND "),
    items.join(", "),
    `ORDER BY ${order.join(", ")} LIMIT ${plan.limit}`,
    params,
  ];
}
