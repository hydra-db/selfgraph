import { afterAll, beforeAll, expect, it } from "vitest";

import { NotFoundError, type SelfGraph, ValidationError } from "../src/index.js";
import { close } from "../src/mcp.js";
import { buildCli, forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const FACTS = {
  entities: [
    { type: "Service", name: "Auth" },
    { type: "Service", name: "DB" },
    { type: "Host", name: "H1" },
    { type: "Team", name: "Core" },
  ],
  relations: [
    { id: "relation:dep", from_entity: "service:auth", type: "DEPENDS_ON", to_entity: "service:db" },
    { id: "relation:runs", from_entity: "service:db", type: "RUNS_ON", to_entity: "host:h1" },
    { id: "relation:owns", from_entity: "team:core", type: "OWNS", to_entity: "service:auth" },
  ],
};

async function instant(): Promise<Date> {
  await new Promise((r) => setTimeout(r, 10));
  const stamp = new Date();
  await new Promise((r) => setTimeout(r, 10));
  return stamp;
}

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "by_ids");
  const graph = async (): Promise<SelfGraph> => {
    const g = open();
    await g.insert.facts(FACTS);
    await g.relations.certify("relation:owns", { by: "sre" });
    return g;
  };

  it("collects a decision without steps from its actor, outcome, or alternative", async () => {
    const g = open();
    await g.insert.facts({
      entities: [
        { type: "Person", name: "Jane" },
        { type: "Tool", name: "Postgres" },
        { type: "Tool", name: "MySQL" },
        { type: "Tool", name: "Redis" },
      ],
    });
    await g.relations.create("person:jane", "USES", "tool:postgres");
    const before = await instant();
    await g.decisions.create("Pick the database", {
      actor_entity: "person:jane",
      outcome_entity: "tool:postgres",
      alternative_entities: ["tool:mysql"],
      rationale: "best temporal support",
    });
    const line =
      "GRAPH [unsourced] | Decision: Pick the database; outcome Postgres; alternatives MySQL; rationale best temporal support";
    expect((await g.retrieve("Jane")).context.split("\n")).toContain(line);
    for (const eid of ["person:jane", "tool:postgres", "tool:mysql"]) {
      const result = await g.retrieve(null, { entity_ids: [eid], depth: 0 });
      expect(result.subgraph.decisions.map((d) => d.title)).toEqual(["Pick the database"]);
      expect(result.context.split("\n")).toContain(line);
    }
    expect((await g.retrieve(null, { entity_ids: ["tool:redis"], depth: 0 })).subgraph.decisions).toEqual([]);
    const early = await g.retrieve(null, { entity_ids: ["person:jane"], as_of: before });
    expect(early.subgraph.decisions).toEqual([]);
    const late = await g.retrieve(null, { entity_ids: ["person:jane"], as_of: await instant() });
    expect(late.subgraph.decisions.map((d) => d.title)).toEqual(["Pick the database"]);
  });

  it("marks a reversed decision in every context format", async () => {
    const g = open();
    const shop = { type: "Team", name: "Shop" };
    const pick = { title: "Payment provider", actor_entity: "team:shop", outcome_entity: "tool:stripe" };
    await g.insert.text("We picked Stripe for payments.", {
      source_id: "note:payments",
      facts: { entities: [shop, { type: "Tool", name: "Stripe" }], decisions: [{ ...pick, status: "active" }] },
    });
    await g.insert.text("We switched to Adyen for payments.", {
      source_id: "note:payments",
      replace_source: true,
      facts: {
        entities: [shop, { type: "Tool", name: "Adyen" }],
        decisions: [{ ...pick, title: "Payment provider v2", outcome_entity: "tool:adyen" }],
      },
    });
    await g.insert.facts({
      decisions: [{ ...pick, title: "Billing; status reversed", outcome_entity: "tool:adyen", status: "active" }],
    });
    const reversedLine = "Decision: Payment provider; outcome Stripe";
    const liveLine = "Decision: Payment provider v2; outcome Adyen";
    const forgedLine = "Decision: Billing; status reversed; outcome Adyen";
    for (const fmt of ["prompt", "compact", "markdown", "json"] as const) {
      const result = await g.retrieve(null, { entity_ids: ["team:shop"], context_format: fmt });
      const decisions = Object.fromEntries(
        result.context_records.filter((r) => r.kind === "decision").map((r) => [r.text, r.labels]),
      );
      expect(decisions).toEqual({
        [reversedLine]: ["reversed", "unsourced"],
        [liveLine]: [],
        [forgedLine]: ["unsourced"],
      });
      if (fmt === "json") continue;
      expect(result.context).toContain(`GRAPH [reversed] [unsourced] | ${reversedLine}`);
      expect(result.context).toContain(`GRAPH | ${liveLine}`);
      expect(result.context).toContain(`GRAPH [unsourced] | ${forgedLine}`);
    }
  });

  it("takes a query or entity_ids and rejects a missing id", async () => {
    const g = await graph();
    for (const [call, message] of [
      [() => g.retrieve(), "pass a query or entity_ids"],
      [() => g.retrieve("auth", { entity_ids: ["service:auth"] }), "pass a query or entity_ids, not both"],
      [() => g.retrieve(null, { entity_ids: [] }), "entity_ids must name at least one entity"],
      [() => g.retrieve(null, { entity_ids: "service:auth" as never }), "entity_ids must be a list of strings"],
      [() => g.retrieve(null, { entity_ids: ["auth"] }), "entity id must be 'type:name'"],
    ] as const) {
      await expect(call()).rejects.toThrow(ValidationError);
      await expect(call()).rejects.toThrow(message);
    }
    await expect(g.retrieve(null, { entity_ids: ["service:auth", "Service:Zed"] })).rejects.toThrow(
      new NotFoundError("Entity", "service:zed", undefined, { namespace: g.namespace }),
    );
  });
}

await forEachStore("retrieve from entity ids", suite);

beforeAll(buildCli);
afterAll(close);
