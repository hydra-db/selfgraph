import { beforeAll, expect, it } from "vitest";

import { SelfGraph } from "../src/index.js";
import type { Schema } from "../src/schema.js";
import { buildCli, KUZU_SPEC, uniqueNs } from "./helpers.js";

const SCHEMA: Schema = {
  entities: [{ name: "Person" }, { name: "Company", aliases: ["org"] }],
  relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }],
};
const OTHER: Schema = { entities: [{ name: "Person" }, { name: "Company" }, { name: "City" }] };

beforeAll(buildCli);

/**
 * Open a graph on the shared Kuzu test store and initialize it.
 *
 * @param namespace (string): the namespace.
 * @param schema (Schema | undefined): the schema to pass, if any.
 * @return (SelfGraph): the graph.
 */
async function open(namespace: string, schema?: Schema): Promise<SelfGraph> {
  const g = new SelfGraph(KUZU_SPEC.make(), { namespace, ...(schema ? { schema } : {}) });
  await g.initialize();
  return g;
}

it("schema versions compare as dotted numbers", async () => {
  const cases: [string, string, boolean][] = [
    ["1.9", "1.10", true],
    ["1.10", "1.9", false],
    ["10", "9", false],
    ["2.0", "2", true],
    ["2", "beta", true],
  ];
  const versions: unknown[] = [];
  for (const [stored, passed] of cases) {
    const ns = uniqueNs("stored_schema");
    await using first = await open(ns, { ...SCHEMA, version: stored });
    await first.entities.create("Ann", "Person");
    await using graph = await open(ns, { ...OTHER, version: passed });
    await graph.entities.create("Paris", "City").catch((e: unknown) => {
      expect(e).toMatchObject({ code: "schema_outdated" });
    });
    await using after = await open(ns);
    versions.push(after.schema?.version);
  }
  expect(versions).toEqual(cases.map(([stored, passed, replaced]) => (replaced ? passed : stored)));
});

it("import snapshot restores the stored schema only into a graph without one", async () => {
  await using source = await open(uniqueNs("stored_schema"), SCHEMA);
  await source.entities.create("Ann", "Person");
  const rows = await source.exportSnapshot();
  const nodes = rows.filter((row) => row.kind === "node").length;
  expect(rows.flatMap((row) => (row.kind === "node" && row.label === "GraphSchema" ? [row.label] : []))).toEqual([
    "GraphSchema",
  ]);
  await using bare = await open(uniqueNs("stored_schema"));
  expect(await bare.importSnapshot(rows)).toEqual({ nodes, edges: 0 });
  expect(bare.schema).toEqual(source.schema);
  await using reopened = await open(bare.namespace);
  expect(reopened.schema).toEqual(source.schema);
  await using other = await open(uniqueNs("stored_schema"), OTHER);
  expect(await other.importSnapshot(rows)).toEqual({ nodes: nodes - 1, edges: 0 });
  await using kept = await open(other.namespace);
  expect(kept.schema).toEqual(other.schema);
});
