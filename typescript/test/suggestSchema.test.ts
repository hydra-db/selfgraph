import { join } from "node:path";

import { afterAll, beforeAll, expect, it } from "vitest";

import { DEFAULT_SETTINGS, type Extraction, type ParsedSchema, SelfGraph, ValidationError } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir, tempKuzu } from "./helpers.js";

const FACTS: Extraction = {
  entities: [
    { type: "person", name: "Ann", properties: { age: 30, born: "1990-01-02", tags: ["a"] } },
    { type: "Person", name: "Bob", properties: { age: 30.5, born: "long ago", nick: null } },
    { type: "Person", name: "Cy", properties: { age: 41, born: "1985-03-04", active: true } },
    { type: "Company", name: "Acme", properties: { founded: "2001-02-03" } },
  ],
  relations: [
    { from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme", properties: { since: 2020 } },
    { from_entity: "person:bob", type: "KNOWS", to_entity: "ghost:x" },
  ],
};
const SCHEMA = {
  entities: [
    { name: "Agent", properties: [{ name: "born", type: "string" as const }] },
    { name: "Person", parent: "Agent", properties: [{ name: "age", type: "float" as const }] },
    { name: "Org" },
  ],
  relations: [{ type: "WORKS_AT", from: { types: ["Agent"] }, to: { types: ["Org"] } }],
};
const spec = (name: string, type: string, required = false) => ({ name, type, required, description: null });

/**
 * Reduce a schema to entity properties and relation endpoints.
 *
 * @param schema (ParsedSchema): the schema.
 * @return (object): each entity type's properties and each relation type's endpoints and properties.
 */
function brief(schema: ParsedSchema): object {
  return {
    entities: Object.fromEntries(schema.entities.map((e) => [e.name, e.properties])),
    relations: Object.fromEntries(schema.relations.map((r) => [r.type, [r.from.types, r.to.types, r.properties]])),
  };
}

function suite(store: StoreSpec) {
  const open = freshGraphs(store, "suggest");

  it("suggests types, properties, and endpoints from stored data", async () => {
    const g = open();
    await g.insert.facts(FACTS, { placeholders: true });
    const schema = await g.suggestSchema();
    expect(brief(schema)).toEqual({
      entities: {
        Company: [spec("founded", "datetime", true)],
        Person: [
          spec("active", "boolean"),
          spec("age", "float", true),
          spec("born", "string", true),
          spec("tags", "json"),
        ],
      },
      relations: {
        KNOWS: [["Person"], [], []],
        WORKS_AT: [["Person"], ["Company"], [spec("since", "integer", true)]],
      },
    });
    expect(brief(await g.suggestSchema({ min_count: 2 }))).toEqual({
      entities: { Person: [spec("age", "float", true), spec("born", "string", true)] },
      relations: {},
    });
    const checked = new SelfGraph(g.store, { namespace: g.namespace, schema, schema_mode: "strict" });
    expect((await checked.insert.facts(FACTS)).warnings).toEqual([]);
  });

  it("suggests datetime only for a full date", async () => {
    const g = open();
    const store = { type: "Store", name: "C", properties: { zip: "1234", floor: "2021-06", opened: "2021-06-01" } };
    const moved = { from_entity: "store:c", type: "IN", to_entity: "mall:x", event_time: "2021-06" };
    const inserted = await g.insert.facts({ entities: [store], relations: [moved] }, { placeholders: true });
    expect(inserted.relations[0]?.event_time).toEqual(new Date("2021-06-01T00:00:00Z"));
    const schema = await g.suggestSchema();
    expect(brief(schema)).toMatchObject({
      entities: {
        Store: [spec("floor", "string", true), spec("opened", "datetime", true), spec("zip", "string", true)],
      },
    });
    const checked = new SelfGraph(g.store, { namespace: g.namespace, schema, schema_mode: "strict" });
    store.properties = { zip: "12345", floor: "3", opened: "2021-06-01T09:00:00Z" };
    expect((await checked.insert.facts({ entities: [store] })).warnings).toEqual([]);
    const month = { ...store, properties: { opened: "2021-06" } };
    expect((await checked.insert.facts({ entities: [month] })).warnings).toEqual([]);
    const words = { ...store, properties: { opened: "June 2021" } };
    await expect(checked.insert.facts({ entities: [words] })).rejects.toThrow("property 'opened' should be datetime");
  });

  it("counts what backs each suggested type, property, and endpoint", async () => {
    const g = open({ schema: SCHEMA });
    await g.insert.facts(FACTS, { placeholders: true });
    const found = await g.suggestSchema({ counts: true });
    expect(found.draft).toEqual(await g.suggestSchema());
    expect(found.counts).toEqual({
      entities: {
        Company: { count: 1, properties: { founded: 1 } },
        Person: { count: 3, properties: { active: 1, age: 3, born: 3, tags: 1 } },
      },
      relations: {
        KNOWS: { count: 1, from_types: { Person: 1 }, to_types: {}, properties: {} },
        WORKS_AT: { count: 1, from_types: { Person: 1 }, to_types: { Company: 1 }, properties: { since: 1 } },
      },
    });
    const missing = await g.suggestSchema({ extend: true, counts: true });
    expect(missing.draft).toEqual(await g.suggestSchema({ extend: true }));
    expect(missing.counts.entities.Person).toEqual({ count: 3, properties: { active: 1, tags: 1 } });
    expect(missing.counts.relations.WORKS_AT?.from_types).toEqual({});
  });

  it("extends a schema with only what it does not declare", async () => {
    const g = open({ schema: SCHEMA });
    await g.insert.facts(FACTS, { placeholders: true });
    expect(brief(await g.suggestSchema({ extend: true }))).toEqual({
      entities: {
        Company: [spec("founded", "datetime", true)],
        Person: [spec("active", "boolean"), spec("tags", "json")],
      },
      relations: {
        KNOWS: [["Person"], [], []],
        WORKS_AT: [[], ["Company"], [spec("since", "integer", true)]],
      },
    });
    const bare = open();
    const missing = bare.suggestSchema({ extend: true });
    await expect(missing).rejects.toThrow(ValidationError);
    await expect(missing).rejects.toMatchObject({ code: "schema_required" });
    await expect(bare.suggestSchema({ min_count: 0 })).rejects.toThrow("min_count must be >= 1, got 0");
    await expect(bare.suggestSchema({ counts: null as unknown as boolean })).rejects.toMatchObject({ field: "counts" });
  });
}

await forEachStore("suggest schema", suite);

const dir = tempDir("sg-suggest-cli-");
beforeAll(buildCli);

it("prints the suggestion or a Neo4j graph schema from the CLI", () => {
  const cli = (args: string[], input?: string) =>
    runCli(["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", "suggest", ...args], {
      input,
      env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined },
    });
  expect(cli(["insert", "facts", "-", "--placeholders"], JSON.stringify(FACTS)).code).toBe(0);
  const out = cli(["--schema", JSON.stringify(SCHEMA), "schema", "suggest", "--extend", "--min-count", "1"]).out;
  expect((out as ParsedSchema).entities.map((e) => e.name)).toEqual(["Company", "Person"]);
  const neo = cli(["schema", "suggest", "--format", "neo4j"]).out as { node_types: { label: string }[]; patterns: [] };
  expect(neo.node_types.map((t) => t.label)).toEqual(["Company", "Person"]);
  expect(neo.patterns).toContainEqual(["Person", "WORKS_AT", "Company"]);
  const counted = cli(["schema", "suggest", "--counts", "--format", "neo4j"]).out;
  expect(counted).toMatchObject({
    draft: neo,
    counts: { entities: { Company: { count: 1, properties: { founded: 1 } } } },
  });
});

const uri = tempKuzu("selfgraph-suggest-mcp-");
afterAll(close);

it("serves suggest_schema as an MCP tool", async () => {
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri });
  expect((await callTool("insert_facts", { facts: FACTS, placeholders: true })).isError).toBe(false);
  const { result } = await callTool("suggest_schema", { min_count: 2 });
  expect((result as ParsedSchema).entities.map((e) => e.name)).toEqual(["Person"]);
  expect((await callTool("suggest_schema", { min_count: 2, counts: true })).result).toEqual({
    draft: result,
    counts: { entities: { Person: { count: 3, properties: { age: 3, born: 3 } } }, relations: {} },
  });
  const neo = (await callTool("suggest_schema", { format: "neo4j" })).result as { node_types: { label: string }[] };
  expect(neo.node_types[0]!.label).toBe("Company");
});
