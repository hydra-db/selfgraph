import { join } from "node:path";

import { afterAll, beforeAll, expect, it } from "vitest";

import { DEFAULT_SETTINGS, type Extraction, type ParsedSchema, ValidationError } from "../src/index.js";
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
});

const uri = tempKuzu("selfgraph-suggest-mcp-");
afterAll(close);

it("serves suggest_schema as an MCP tool", async () => {
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri });
  expect((await callTool("insert_facts", { facts: FACTS, placeholders: true })).isError).toBe(false);
  const { result } = await callTool("suggest_schema", { min_count: 2 });
  expect((result as ParsedSchema).entities.map((e) => e.name)).toEqual(["Person"]);
  const neo = (await callTool("suggest_schema", { format: "neo4j" })).result as { node_types: { label: string }[] };
  expect(neo.node_types[0]!.label).toBe("Company");
});
