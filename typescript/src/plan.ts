import { ValidationError } from "./errors.js";
import { canonicalId, normalizeRelType, normalizeText } from "./ids.js";
import { comparePy, pyRepr } from "./internal/py.js";
import { toIso } from "./internal/time.js";
import type { ParsedQueryPlan } from "./models.js";
import { cleanText } from "./ops.js";
import type { StorePlan } from "./protocols.js";
import { pageLimit } from "./resources/common.js";
import { entityTypeSpellings, type ParsedSchema, relationTypeForms } from "./schema.js";
import { requireIdentifier } from "./stores/cypherPrimitives.js";
import { keyHint, parseTime, requireStr, typeName } from "./validate.js";

type Alias = "a" | "b" | "r";

const FIELDS = { node: ["id", "type", "name", "created_at", "updated_at"], relation: ["id", "type", "created_at"] };

const bound = (name: string, aliases: ReadonlyMap<string, Alias>, where: string): Alias => {
  const alias = aliases.get(name);
  if (alias !== undefined) return alias;
  throw new ValidationError(
    `${where} uses undeclared variable ${pyRepr(name)} (declared: ${[...aliases.keys()].join(", ")})`,
    { code: "unbound_variable", field: where },
  );
};

/**
 * Resolve a "variable.field" reference.
 *
 * @param where (string): its place in the plan.
 * @return ([Alias, string]): the store alias and the field.
 */
function fieldOf(ref: string, aliases: ReadonlyMap<string, Alias>, where: string): [Alias, string] {
  const dot = ref.indexOf(".");
  if (dot < 0) {
    throw new ValidationError(`${where} must be variable.field, such as 'p.name', got ${pyRepr(ref)}`, {
      field: where,
    });
  }
  const alias = bound(ref.slice(0, dot), aliases, where);
  const name = ref.slice(dot + 1);
  const kind = alias === "r" ? "relation" : "node";
  if (!FIELDS[kind].includes(name)) {
    throw new ValidationError(
      `${where} names unknown ${kind} field ${pyRepr(name)}${keyHint(name, FIELDS[kind], "fields")}`,
      { code: "unsupported_plan", field: where },
    );
  }
  return [alias, name];
}

/**
 * Check a filter value.
 *
 * @param where (string): its place in the plan.
 * @return (string): the form the graph stores.
 */
function storedValue(value: unknown, alias: Alias, name: string, op: string, where: string): string {
  requireStr(where, value);
  if (op === "starts_with") return normalizeText(value);
  if (name.endsWith("_at")) return toIso(parseTime(value, where))!;
  if (name === "id") return alias === "r" ? value : canonicalId(value);
  return cleanText(value);
}

/**
 * Check a plan's pattern.
 *
 * @return (Map<string, Alias>): each variable's store alias: a node a or b, the relation r.
 */
function aliasesOf(plan: ParsedQueryPlan): Map<string, Alias> {
  const [relation] = plan.relations;
  if (plan.relations.length > 1 || plan.nodes.length !== (relation ? 2 : 1)) {
    throw new ValidationError(
      "a query plan reads one node, or one relation between two nodes; " +
        `got nodes: ${plan.nodes.length}, relations: ${plan.relations.length}`,
      { code: "unsupported_plan" },
    );
  }
  const names = [...plan.nodes, ...plan.relations].map((part) => part.var);
  for (const name of names) {
    requireIdentifier(name, "query plan variable");
    if (names.indexOf(name) !== names.lastIndexOf(name))
      throw new ValidationError(`the query plan declares variable ${pyRepr(name)} twice`);
  }
  if (!relation) return new Map([[names[0]!, "a"]]);
  const nodes = new Map<string, Alias>(plan.nodes.map((node) => [node.var, "a"]));
  bound(relation.from_node, nodes, "relations[0].from_node");
  bound(relation.to_node, nodes, "relations[0].to_node");
  if (relation.from_node === relation.to_node) {
    throw new ValidationError("relations[0] must join two different nodes", { code: "unsupported_plan" });
  }
  return new Map([
    [relation.from_node, "a"],
    [relation.to_node, "b"],
    [relation.var, "r"],
  ]);
}

/**
 * Check a query plan and resolve its variables, types, and values to what a store reads.
 *
 * @param plan (ParsedQueryPlan): the plan.
 * @param schema (ParsedSchema | null): the active schema, whose aliases a type also matches.
 * @return (StorePlan): the resolved plan, sorted by id last so its order is total.
 */
export function resolvePlan(plan: ParsedQueryPlan, schema: ParsedSchema | null): StorePlan {
  const aliases = aliasesOf(plan);
  const where: StorePlan["where"] = [];
  plan.nodes.forEach((node, i) => {
    if (node.type === null) return;
    requireStr(`nodes[${i}].type`, node.type);
    const types = new Set(entityTypeSpellings(cleanText(node.type), schema));
    where.push([aliases.get(node.var)!, "type", "in", [...types].sort(comparePy)]);
  });
  for (const { type } of plan.relations) {
    if (type !== null)
      where.push(["r", "type", "in", [...relationTypeForms(normalizeRelType(type), schema)].sort(comparePy)]);
  }
  plan.where.forEach(({ field, op, value }, i) => {
    const [alias, name] = fieldOf(field, aliases, `where[${i}].field`);
    const at = `where[${i}].value`;
    if (op !== "in") {
      where.push([alias, name, op, storedValue(value, alias, name, op, at)]);
      return;
    }
    if (!Array.isArray(value) || !value.length) {
      const got = Array.isArray(value) ? "an empty list" : typeName(value);
      throw new ValidationError(`${at} must be a non-empty list of strings for 'in', got ${got}`, { field: at });
    }
    where.push([alias, name, op, value.map((v, j) => storedValue(v, alias, name, op, `${at}[${j}]`))]);
  });
  if (!plan.select.length) throw new ValidationError("select must name at least one field", { field: "select" });
  const select = new Map(plan.select.map((ref, i) => [ref, fieldOf(ref, aliases, `select[${i}]`)]));
  const order_by: StorePlan["order_by"] = plan.order_by.map((item, i) => [
    ...fieldOf(item.field, aliases, `order_by[${i}].field`),
    item.descending,
  ]);
  order_by.push([plan.relations.length ? "r" : "a", "id", false]);
  const limit = pageLimit({ limit: plan.limit });
  return { relation: plan.relations.length > 0, where, select: [...select.values()], order_by, limit };
}
