import { join } from "node:path";

import { afterAll, beforeAll, expect, it } from "vitest";

import { DEFAULT_SETTINGS, NotFoundError, type SelfGraph, ValidationError } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir, tempKuzu } from "./helpers.js";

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

  it("seeds from the given entities at full score with their context", async () => {
    const g = await graph();
    await g.insert.text("Auth keeps sessions short.", { source_id: "note" });
    const result = await g.retrieve(null, { entity_ids: ["Service:Auth", "service:auth"], depth: 1 });
    expect(result.seeds).toEqual([{ id: "service:auth", score: 1, entity: await g.entities.get("service:auth") }]);
    expect([result.query, result.tiers]).toEqual(["", { seeds: "entity_ids", traversal: "bfs", rerank: "off" }]);
    expect(result.subgraph.entities.map((e) => e.id).sort()).toEqual(["service:auth", "service:db", "team:core"]);
    expect(result.context).toContain("GRAPH [certified] | Core -[OWNS]-> Auth");
    expect(result.context).toContain("GRAPH | Auth -[DEPENDS_ON]-> DB");
    expect(result.context).toContain("SOURCE | Auth keeps sessions short.");
    const deep = await g.retrieve(null, { entity_ids: ["service:auth"], depth: 2 });
    expect(deep.context).toContain("GRAPH | DB -[RUNS_ON]-> H1");
    const both = await g.retrieve(null, { entity_ids: ["host:h1", "team:core"], k: 1, depth: 0, strategy: "ppr" });
    expect(both.seeds).toEqual([
      { id: "host:h1", score: 1, entity: await g.entities.get("host:h1") },
      { id: "team:core", score: 1, entity: await g.entities.get("team:core") },
    ]);
    expect(both.subgraph.entities.map((e) => e.id).sort()).toEqual(["host:h1", "team:core"]);
  });

  it("reads the graph as of a time from the given entities", async () => {
    const g = open({
      schema: {
        entities: [{ name: "Person" }, { name: "Company" }],
        relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }],
      },
      contradiction: "supersede",
    });
    await g.insert.facts({
      entities: [
        { type: "Person", name: "Ann" },
        { type: "Company", name: "Acme" },
        { type: "Company", name: "Globex" },
      ],
    });
    await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    const before = await instant();
    await g.relations.create("person:ann", "WORKS_AT", "company:globex");
    for (const [at, kept, gone] of [
      [before, "Acme", "Globex"],
      [null, "Globex", "Acme"],
    ] as const) {
      const { context } = await g.retrieve(null, { entity_ids: ["person:ann"], as_of: at });
      expect(context).toContain(`Ann -[WORKS_AT]-> ${kept}`);
      expect(context).not.toContain(`Ann -[WORKS_AT]-> ${gone}`);
    }
    expect((await g.retrieve(null, { entity_ids: ["person:ann"], known_at: before })).context).not.toContain("Globex");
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
      new NotFoundError("Entity", "service:zed"),
    );
  });
}

await forEachStore("retrieve from entity ids", suite);

const dir = tempDir("sg-by-ids-cli-");
const kuzu = ["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", "cli_by_ids"];
const cli = (args: string[], input?: string) =>
  runCli([...kuzu, ...args], { input, env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined } });

beforeAll(buildCli);
afterAll(close);

it("retrieves from --entity on the CLI and entity_ids on MCP", async () => {
  expect(cli(["insert", "facts", "-"], JSON.stringify(FACTS)).code).toBe(0);
  const out = cli(["retrieve", "--entity", "Service:Auth", "--entity", "team:core", "--depth", "0"]);
  expect(
    (out.out as { seeds: Array<{ id: string; score: number; entity: { id: string } }> }).seeds.map((s) => [
      s.id,
      s.score,
      s.entity.id,
    ]),
  ).toEqual([
    ["service:auth", 1, "service:auth"],
    ["team:core", 1, "team:core"],
  ]);
  const neither = cli(["retrieve"]);
  expect([neither.code, neither.err]).toEqual([2, expect.stringContaining("pass a query or entity_ids")]);
  const missing = cli(["retrieve", "--entity", "service:zed"]);
  expect([missing.code, missing.err]).toEqual([
    1,
    expect.stringContaining("error[not_found]: Entity 'service:zed' does not exist"),
  ]);

  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-by-ids-mcp-"), namespace: "mcp_by_ids" });
  expect((await callTool("insert_facts", { facts: FACTS })).isError).toBe(false);
  const found = await callTool("retrieve", { entity_ids: ["service:db"], depth: 1 });
  expect(found.isError).toBe(false);
  expect(found.result).toMatchObject({ seeds: [{ id: "service:db", score: 1 }] });
  expect((found.result as { context: string }).context).toContain("DB -[RUNS_ON]-> H1");
  expect((await callTool("retrieve", {})).result).toMatchObject({ error: expect.stringContaining("pass a query") });
  expect((await callTool("retrieve", { entity_ids: ["service:zed"] })).result).toMatchObject({
    error_type: "NotFoundError",
  });
});
