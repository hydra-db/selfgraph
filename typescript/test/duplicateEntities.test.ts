import { join } from "node:path";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { DEFAULT_SETTINGS, type DuplicateEntitiesOptions, type SelfGraph, ValidationError } from "../src/index.js";
import { buildServer, callTool, close, configure } from "../src/mcp.js";
import { DefaultResolver } from "../src/resolution.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir, tempKuzu } from "./helpers.js";

const PEOPLE = [
  { type: "Person", name: "Ada Lovelace", external_ids: { crm: "1" } },
  { type: "Person", name: "Augusta King", external_ids: { crm: "1" } },
  { type: "Person", name: "Jonathan Smithers" },
  { type: "Person", name: "Jonathon Smithers" },
];
const FACTS = {
  entities: [
    ...PEOPLE,
    { type: "Company", name: "Initech", external_ids: { crm: "7" } },
    { type: "Company", name: "Initech Systems", aliases: ["Initech"] },
    { type: "Company", name: "Initrode", external_ids: { crm: "7" } },
    { type: "Product", name: "Initech" },
    { type: "Place", name: "New York", aliases: ["NYC"] },
    { type: "Place", name: "Big Apple", aliases: ["nyc"] },
    { type: "Project", name: "Project 12" },
    { type: "Project", name: "Project 13" },
  ],
  relations: [{ from_entity: "person:ada-lovelace", type: "VISITED", to_entity: "place:nyc" }],
};
const INITECH = ["company:initech", "company:initech-systems", "company:initrode"];
const ADA = ["person:ada-lovelace", "person:augusta-king"];
const SMITHERS = ["person:jonathan-smithers", "person:jonathon-smithers"];
const NYC = ["place:big-apple", "place:new-york"];

/**
 * List the duplicate groups as [entities, reason, confidence] with the confidence to four decimals.
 *
 * @param g (SelfGraph): the graph.
 * @param options (DuplicateEntitiesOptions): the finder options.
 * @return (Promise<unknown[]>): the groups.
 */
async function groups(g: SelfGraph, options: DuplicateEntitiesOptions = {}): Promise<unknown[]> {
  const found = await g.maintenance.duplicateEntities(options);
  return found.map((d) => [d.entities, d.reason, Math.round(d.confidence * 1e4) / 1e4]);
}

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "dupes");

  it("groups the pairs the default resolver would merge", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts(FACTS, { placeholders: true });
    expect((await g.entities.get("place:nyc"))!.placeholder).toBe(true);
    expect(await groups(g)).toEqual([
      [INITECH, "external_id", 1],
      [ADA, "external_id", 1],
      [SMITHERS, "similarity", 0.9765],
      [NYC, "alias", 0.95],
    ]);
    expect(await groups(g, { limit: 1 })).toEqual([[INITECH, "external_id", 1]]);
    expect(await groups(g, { type: "PERSON", threshold: 1 })).toEqual([[ADA, "external_id", 1]]);
    expect(await groups(g, { threshold: 0.5, type: "project" })).toEqual([]);
  });

  it("refuses a similarity pass over max_comparisons", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts(FACTS, { placeholders: true });
    const full = await groups(g);
    expect(await groups(g, { max_comparisons: 16 })).toEqual(full);
    const err = await g.maintenance.duplicateEntities({ max_comparisons: 15 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err).toMatchObject({ code: "scan_too_large", field: "max_comparisons" });
    expect((err as Error).message).toBe(
      "duplicate_entities would compare 16 same-type name and alias pairs, more than max_comparisons 15; " +
        "the largest type 'Person' has 4 entities",
    );
    expect(await groups(g, { type: "Place", max_comparisons: 4 })).toEqual([[NYC, "alias", 0.95]]);
    await expect(g.maintenance.duplicateEntities({ type: "Place", max_comparisons: 3 })).rejects.toThrow(
      "compare 4 same-type name and alias pairs",
    );
    expect(await open().maintenance.duplicateEntities({ max_comparisons: 1 })).toEqual([]);
    for (const max_comparisons of [0, 1.5]) {
      const bad = await g.maintenance.duplicateEntities({ max_comparisons }).catch((e: unknown) => e);
      expect(bad).toMatchObject({ code: "invalid_argument", field: "max_comparisons" });
    }
  });

  it("yields to the event loop while it scores pairs", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts({ entities: Array.from({ length: 30 }, (_, i) => ({ type: "Person", name: `Person ${i}` })) });
    const score = DefaultResolver.prototype.score;
    const slow = vi.spyOn(DefaultResolver.prototype, "score").mockImplementation(function (
      this: DefaultResolver,
      a,
      b,
    ) {
      const until = Date.now() + 1;
      while (Date.now() < until);
      return score.call(this, a, b);
    });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 0);
    try {
      expect(await g.maintenance.duplicateEntities()).toEqual([]);
    } finally {
      clearInterval(timer);
      slow.mockRestore();
    }
    expect(ticks).toBeGreaterThan(5);
  });

  it("stops a scan when its signal aborts, and the next call does not wait", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts({ entities: Array.from({ length: 80 }, (_, i) => ({ type: "Person", name: `Person ${i}` })) });
    const score = DefaultResolver.prototype.score;
    let scored = 0;
    const slow = vi.spyOn(DefaultResolver.prototype, "score").mockImplementation(function (
      this: DefaultResolver,
      a,
      b,
    ) {
      scored++;
      const until = Date.now() + 1;
      while (Date.now() < until);
      return score.call(this, a, b);
    });
    try {
      const abort = new AbortController();
      const scan = g.maintenance.duplicateEntities({ signal: abort.signal }).catch((e: unknown) => e);
      setTimeout(() => abort.abort(), 100);
      expect(await scan).toMatchObject({ name: "AbortError" });
      const stoppedAt = scored;
      const started = Date.now();
      expect(await g.maintenance.duplicateEntities({ type: "Place" })).toEqual([]);
      expect(Date.now() - started).toBeLessThan(1000);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(scored).toBe(stoppedAt);
      expect(stoppedAt).toBeLessThan(3160 / 2);
    } finally {
      slow.mockRestore();
    }
  });

  it("follows schema type compatibility and feeds entities.merge", async () => {
    const schema = { entities: [{ name: "Org" }, { name: "Company", parent: "Org" }, { name: "Person" }] };
    const g = open({ schema, resolver: "exact" });
    await g.insert.facts({
      entities: [
        { type: "Org", name: "Acme", external_ids: { t: "1" } },
        { type: "Company", name: "Acme Widgets", external_ids: { t: "1" } },
        { type: "Person", name: "Acme", external_ids: { t: "1" } },
      ],
    });
    const pair = [["company:acme-widgets", "org:acme"], "external_id", 1];
    expect(await groups(g)).toEqual([pair]);
    expect(await groups(g, { type: "company" })).toEqual([pair]);
    expect(await groups(g, { type: "Person" })).toEqual([]);
    await g.entities.merge("org:acme", "company:acme-widgets");
    expect(await groups(g)).toEqual([]);
  });

  it.each([
    [{ threshold: 0 }, undefined],
    [{ threshold: 1.5 }, undefined],
    [{ threshold: true as unknown as number }, undefined],
    [{ limit: 0 }, "limit"],
  ])("rejects %j", async (options, field) => {
    const err = await open()
      .maintenance.duplicateEntities(options)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as { field?: string }).field).toBe(field);
  });
}

await forEachStore("maintenance.duplicateEntities", suite);

const dir = tempDir("sg-dupes-cli-");
const uri = tempKuzu("sg-dupes-mcp-");
beforeAll(buildCli);
afterAll(close);

it("lists duplicate entities from the CLI", () => {
  const kuzu = ["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", "cli_dupes"];
  const env = { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined };
  const facts = JSON.stringify(FACTS);
  const insert = runCli([...kuzu, "insert", "facts", "-", "--resolver", "exact", "--placeholders"], {
    input: facts,
    env,
  });
  expect(insert.code).toBe(0);
  const args = ["maintenance", "duplicate-entities", "--type", "person", "--threshold", "1", "--limit", "5"];
  expect(runCli([...kuzu, ...args], { env }).out).toEqual([{ entities: ADA, reason: "external_id", confidence: 1 }]);
  const bounded = runCli([...kuzu, "maintenance", "duplicate-entities", "--max-comparisons", "10"], { env });
  expect(bounded.code).not.toBe(0);
  expect(bounded.err).toContain("scan_too_large");
});

it("serves maintenance_duplicate_entities as a read-only MCP tool", async () => {
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: "mcp_dupes", tools: "all" });
  expect((await callTool("insert_facts", { facts: { entities: PEOPLE }, resolver: "exact" })).isError).toBe(false);
  const { result } = await callTool("maintenance_duplicate_entities", { type: "Person", limit: 1 });
  expect(result).toEqual([{ entities: ADA, reason: "external_id", confidence: 1 }]);
  const bounded = await callTool("maintenance_duplicate_entities", { max_comparisons: 5 });
  expect(bounded.isError).toBe(true);
  expect(bounded.result).toMatchObject({ code: "scan_too_large", field: "max_comparisons" });
  expect((await callTool("maintenance_duplicate_entities", { max_comparisons: null })).result).toHaveLength(2);
  const aborted = await callTool("maintenance_duplicate_entities", {}, new Set(), undefined, AbortSignal.abort());
  expect(aborted.isError).toBe(true);
  expect(JSON.stringify(aborted.result)).toContain("aborted");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [server, client] = [await buildServer(), new Client({ name: "test", version: "0" })];
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  try {
    const tool = (await client.listTools()).tools.find((t) => t.name === "maintenance_duplicate_entities");
    expect(tool!.annotations).toEqual({ readOnlyHint: true });
    expect((tool!.inputSchema.properties as Record<string, { default?: unknown }>).max_comparisons!.default).toBe(
      1_000_000,
    );
    expect(tool!.description).toContain("scan_too_large");
  } finally {
    await client.close();
  }
});
