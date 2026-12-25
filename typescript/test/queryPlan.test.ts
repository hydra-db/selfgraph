import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SelfGraph } from "../src/client.js";
import type { FactsInput, QueryPlan } from "../src/models.js";
import type { GraphStore } from "../src/protocols.js";
import type { Schema } from "../src/schema.js";
import { CypherStore } from "../src/stores/cypher.js";
import { HydraDBStore } from "../src/stores/hydradb.js";
import { KuzuStore } from "../src/stores/kuzu.js";
import { forEachStore, freshGraphs, type StoreSpec, tempKuzu } from "./helpers.js";

const CASES: Record<"cypher" | "hydradb", string> & {
  schema: Schema;
  facts: FactsInput;
  plans: [QueryPlan, unknown][];
} = JSON.parse(readFileSync(new URL("../../tests/fixtures/query-plans.json", import.meta.url), "utf8"));
const JOBS = CASES.plans.find(([plan]) => plan.relations)![0];

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "query_plan");

  it("returns a plan's rows or names the part at fault", async () => {
    const g = open({ schema: CASES.schema });
    await g.insert.facts(CASES.facts);
    await new SelfGraph(g.store, { namespace: `${g.namespace}-other` }).entities.create("ab", "Person");
    const rid = (await g.relations.list({ from_entity: "person:0", type: "WORKS_AT" })).items[0]!.id;
    await g.relations.update(rid, { set_properties: { role: "engineer" } });
    for (const [plan, expected] of CASES.plans) {
      const got = await g.query(plan).then(
        ({ rows, columns }) => ({ rows, columns }),
        (e) => (expected === null ? null : [e.code, e.field ?? null, e.message]),
      );
      const failed = expected === null || typeof (expected as unknown[])[0] === "string";
      expect(got, JSON.stringify(plan)).toEqual(failed ? expected : { rows: expected, columns: plan.select });
    }
    await g.relations.delete(rid);
    expect((await g.query(JOBS)).rows.map((row) => row["p.name"])).toEqual(["ab c"]);
  });
}

describe("query plan rendering", () => {
  const auth = ["neo4j", "unused"] as const;
  it.each([
    [new CypherStore("bolt://127.0.0.1:1", { auth }), CASES.cypher],
    [new HydraDBStore("bolt://127.0.0.1:1", { auth }), CASES.hydradb],
  ])("renders each server store's own dialect", async (store, query) => {
    const ran: unknown[][] = [];
    Object.assign(store, {
      initialize: async () => undefined,
      _run: async (...args: unknown[]) => {
        ran.push(args);
        return { columns: [], rows: [], counters: {}, warnings: [] };
      },
    });
    const g = new SelfGraph(store as GraphStore, { namespace: "n" });
    const result = await g.query({ ...JOBS, where: [{ field: "c.id", value: "company:acme" }] });
    await g.close();
    expect(ran.at(-1)!.slice(0, 2)).toEqual([result.query, result.params]);
    expect(result.query).toBe(query);
    expect(result.params).toEqual({ ns: "n", p0: ["Company"], p1: ["WORKS_AT"], p2: "company:acme" });
  });
});

it("seeks a node id on Kuzu's primary key", async () => {
  const g = new SelfGraph(new KuzuStore(tempKuzu("sg-plan-pk-"), { buffer_pool_size: 128 << 20 }), { namespace: "n" });
  await g.insert.facts(CASES.facts);
  const where: QueryPlan["where"] = [
    { field: "c.id", value: "Company:Acme" },
    { field: "p.id", op: "ne", value: "person:0" },
  ];
  const { query, rows } = await g.query({ ...JOBS, where });
  await g.close();
  expect(query).toContain(" AND b.pk = $p2 AND a.id <> $p3 RETURN ");
  expect(rows.map((row) => row["p.name"])).toEqual(["ab c"]);
});

await forEachStore("query plans", suite);
