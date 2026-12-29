import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { DEFAULT_SETTINGS, NotFoundError, type SelfGraph, ValidationError } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { buildCli, forEachStore, freshGraphs, instant, runCli, type StoreSpec, tempDir, tempKuzu } from "./helpers.js";

const dir = tempDir("sg-by-ids-cli-");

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

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "by_ids");
  const graph = async (): Promise<SelfGraph> => {
    const g = open();
    await g.insert.facts(FACTS);
    await g.relations.certify("relation:owns", { by: "sre" });
    return g;
  };

  it("seeds from the given entities at full score with their context", async () => {
    const g = await graph();
    await g.insert.text("Auth keeps sessions short.", { source_id: "note" });
    const result = await g.retrieve(null, { entity_ids: ["Service:Auth", "service:auth"], depth: 1 });
    expect(result.seeds).toEqual([
      { id: "service:auth", score: 1, matched: [], entity: await g.entities.get("service:auth") },
    ]);
    expect([result.query, result.tiers]).toEqual(["", { seeds: "entity_ids", traversal: "bfs", rerank: "off" }]);
    expect(result.subgraph.entities.map((e) => e.id).sort()).toEqual(["service:auth", "service:db", "team:core"]);
    expect(result.context).toContain("GRAPH [certified] [unsourced] | Core -[OWNS]-> Auth");
    expect(result.context).toContain("GRAPH [unsourced] | Auth -[DEPENDS_ON]-> DB");
    expect(result.context).toContain("SOURCE | Auth keeps sessions short.");
    const deep = await g.retrieve(null, { entity_ids: ["service:auth"], depth: 2 });
    expect(deep.context).toContain("GRAPH [unsourced] | DB -[RUNS_ON]-> H1");
    const both = await g.retrieve(null, { entity_ids: ["host:h1", "team:core"], k: 1, depth: 0, strategy: "ppr" });
    expect(both.seeds).toEqual([
      { id: "host:h1", score: 1, matched: [], entity: await g.entities.get("host:h1") },
      { id: "team:core", score: 1, matched: [], entity: await g.entities.get("team:core") },
    ]);
    expect(both.subgraph.entities.map((e) => e.id).sort()).toEqual(["host:h1", "team:core"]);
  });

  it("orders decisions by their nearest entity and caps those reached through entities", async () => {
    const g = open();
    const topics = Array.from({ length: 20 }, (_, i) => ({ type: "Topic", name: `T${i}` }));
    await g.insert.facts({
      entities: [{ type: "Tool", name: "Postgres" }, { type: "Person", name: "Jane" }, ...topics],
    });
    await g.relations.create("tool:postgres", "USED_BY", "person:jane");
    await g.decisions.create("Choose Postgres over MySQL", { outcome_entity: "tool:postgres" });
    for (let i = 0; i < 20; i++) {
      await g.decisions.create(`Unrelated choice ${i}`, { actor_entity: "person:jane", outcome_entity: `topic:t${i}` });
    }
    const result = await g.retrieve("Postgres", { budget_tokens: 60 });
    expect(result.subgraph.decisions[0].title).toBe("Choose Postgres over MySQL");
    expect(result.context.split("\n")).toContain(
      "GRAPH [unsourced] | Decision: Choose Postgres over MySQL; outcome Postgres",
    );
    const capped = await g.retrieve("Postgres", { max_nodes: 2 });
    expect(capped.subgraph.decisions[0].title).toBe("Choose Postgres over MySQL");
    expect(capped.subgraph.decisions).toHaveLength(2);
  });

  it("caps decisions after the as_of visibility check", async () => {
    const g = open();
    const eventTime = new Date(Date.UTC(2020, 0, 1));
    const validTime = new Date(Date.UTC(2025, 0, 1));
    await g.insert.facts({
      entities: [
        { type: "Tool", name: "Postgres" },
        { type: "Person", name: "Jane" },
        { type: "Topic", name: "X" },
        { type: "Person", name: "Cy" },
        { type: "Person", name: "Dee" },
      ],
    });
    await g.relations.create("tool:postgres", "USED_BY", "person:jane", { event_time: eventTime });
    const future = await g.relations.create("person:cy", "KNOWS", "person:dee", {
      event_time: new Date(Date.UTC(2030, 0, 1)),
    });
    for (let i = 0; i < 3; i++) {
      await g.decisions.create(`Near ${i}`, {
        actor_entity: "tool:postgres",
        steps: [future.id],
        event_time: eventTime,
      });
    }
    for (let i = 0; i < 2; i++) {
      await g.decisions.create(`Far ${i}`, {
        actor_entity: "person:jane",
        outcome_entity: "topic:x",
        event_time: eventTime,
      });
    }
    const knownAt = await instant();
    for (const max_nodes of [2, 50]) {
      const result = await g.retrieve("Postgres", { as_of: validTime, known_at: knownAt, max_nodes });
      expect(result.subgraph.decisions.map((d) => d.title).sort()).toEqual(["Far 0", "Far 1"]);
    }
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

  it("quotes evidence that does not name the entity", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    const facts = {
      entities: [{ type: "City", name: "Lisbon" }],
      relations: [{ from_entity: "person:ann", type: "LIVES_IN", to_entity: "city:lisbon" }],
    };
    await g.insert.text("I moved to Lisbon last spring.", { source_id: "turn-1", facts });
    const result = await g.retrieve(null, { entity_ids: ["person:ann"], depth: 1 });
    expect(result.context_records.filter((r) => r.kind === "passage").map((r) => r.text)).toEqual([
      "I moved to Lisbon last spring.",
    ]);
  });

  it("filters by type what the walk reaches, not where it starts", async () => {
    const g = open();
    const names = ["Ann", "Bob"];
    await g.insert.facts({
      entities: [...names.map((name) => ({ type: "Person", name })), { type: "Company", name: "Acme" }],
      relations: names.map((n) => ({
        from_entity: `person:${n.toLowerCase()}`,
        type: "WORKS_AT",
        to_entity: "company:acme",
      })),
      decisions: [{ title: "Zebra plan", outcome_entity: "company:acme" }],
    });
    for (const query of ["Acme", "zebra"]) {
      const found = await g.retrieve(query, { types: ["Person"] });
      expect(found.subgraph.entities.map((e) => e.id).sort(), query).toEqual(["person:ann", "person:bob"]);
    }
  });

  it("quotes a source that backs only a fact", async () => {
    const g = open();
    await g.insert.facts({
      entities: [
        { type: "Person", name: "Ann" },
        { type: "City", name: "Lisbon" },
        { type: "Drink", name: "Tea" },
      ],
    });
    const ann = "person:ann";
    const turns = {
      "I moved here.": { relations: [{ from_entity: ann, type: "LIVES_IN", to_entity: "city:lisbon" }] },
      "I drink it daily.": { preferences: [{ subject_entity: ann, key: "drink", value_entity: "drink:tea" }] },
      "I will not leave.": { decisions: [{ title: "Stay for good", actor_entity: ann }] },
    };
    for (const [i, [text, facts]] of Object.entries(turns).entries()) {
      await g.insert.text(text, { source_id: `turn-${i}`, facts });
    }
    const quoted = async (options: { source_ids?: string[]; max_passages?: number } = {}) =>
      (await g.retrieve(null, { entity_ids: [ann], ...options })).context_records
        .filter((r) => r.kind === "passage")
        .map((r) => r.text);
    expect((await quoted()).sort()).toEqual(Object.keys(turns).sort());
    expect(await quoted({ source_ids: ["turn-1"] })).toEqual(["I drink it daily."]);
    expect(await quoted({ max_passages: 2 })).toHaveLength(2);
  });

  it("keeps every entity a kept fact of the source names", async () => {
    const g = open();
    const entity = (type: string, name: string) => ({ type, name, properties: { team: "Core" } });
    await g.insert.facts({
      entities: [
        entity("Person", "Ann"),
        entity("Meal", "Lunch"),
        ...["Tea", "Water", "Mate"].map((name) => entity("Drink", name)),
      ],
    });
    const ann = "person:ann";
    for (const other of ["drink:tea", "meal:lunch", "drink:water", "drink:mate"]) {
      await g.relations.create(ann, "KNOWS", other);
    }
    const likes = { subject_entity: ann, key: "drink", value_entity: "drink:tea", about_entity: "meal:lunch" };
    const pick = { title: "Order water", actor_entity: ann, outcome_entity: "drink:water" };
    await g.insert.text("Ann and tea.", { source_id: "note", facts: { preferences: [likes], decisions: [pick] } });
    const found = await g.retrieve("Ann", { source_ids: ["note"] });
    const ids = ["drink:tea", "drink:water", "meal:lunch", ann];
    expect(found.subgraph.entities.map((e) => e.id).sort()).toEqual(ids);
    const lines = found.context_records.filter((r) => r.kind === "entity").map((r) => r.id);
    expect(lines.sort()).toEqual(ids);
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

it("takes the passage and filter options on the CLI and MCP", async () => {
  const facts = {
    entities: [
      { type: "Person", name: "Ann" },
      { type: "Company", name: "Acme" },
    ],
    relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme" }],
  };
  const shell = (args: string[], input?: string) =>
    runCli(["--store", "kuzu", "--uri", join(dir, "filters.kuzu"), "--namespace", "cli_filters", ...args], {
      input,
      env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined },
    });
  expect(shell(["insert", "facts", "-"], JSON.stringify(facts)).code).toBe(0);
  const args = ["retrieve", "Ann", "--type", "Person", "--relation-type", "WORKS_AT", "--max-passages", "0"];
  const out = shell(args).out as { subgraph: { entities: { id: string }[] }; omitted_records: number };
  expect([out.subgraph.entities.map((e) => e.id), out.omitted_records]).toEqual([["person:ann"], 0]);
  expect((shell(["retrieve", "Ann", "--source-id", "none"]).out as { context: string }).context).toBe("");
  expect((shell(["search", "Ann", "--source-id", "none"]).out as { hits: unknown[] }).hits).toEqual([]);

  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-filters-mcp-"), namespace: "mcp_filters" });
  expect((await callTool("insert_facts", { facts })).isError).toBe(false);
  await callTool("insert_text", { text: "Ann works at Acme.", source_id: "note", facts: { entities: [] } });
  const found = await callTool("retrieve", {
    query: "Ann Acme",
    max_passages: 0,
    types: ["Person"],
    include_subgraph: true,
  });
  const result = found.result as { subgraph: { entities: { id: string }[] }; context_records: { kind: string }[] };
  expect(result.subgraph.entities.map((e) => e.id)).toEqual(["person:ann"]);
  expect(result.context_records.some((r) => r.kind === "passage")).toBe(false);
  const sourced = await callTool("retrieve", { query: "Ann Acme", relation_types: ["WORKS_AT"], source_ids: ["note"] });
  expect(sourced.result).toMatchObject({ omitted_records: 0, context_tokens: expect.any(Number) });
  expect((sourced.result as { context: string }).context).not.toContain("WORKS_AT");
  const hits = await callTool("search", { query: "Ann", source_ids: ["note"] });
  expect((hits.result as { hits: { kind: string }[] }).hits.map((h) => h.kind)).toEqual(["passage"]);
});
