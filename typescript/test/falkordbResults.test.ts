import { FalkorDB } from "falkordb";
import { expect, it } from "vitest";
import { FalkorDBStore } from "../src/index.js";
import { LABELS } from "../src/labels.js";
import { LOOKUP_INDEXES } from "../src/stores/cypherPrimitives.js";
import { forEachStore, freshGraphs, uniqueNs } from "./helpers.js";

await forEachStore("Cypher results", (spec) => {
  const fresh = freshGraphs(spec, "cypher_results");

  it.skipIf(["kuzu", "hydradb", "sqlite"].includes(spec.name))("decodes path properties", async () => {
    const g = fresh();
    const ns = g.namespace;
    await g.runCypher(
      "CREATE (a:PathTest {ns:$ns, id:'1', _lock:1})-[:REL {w:2, _lock:1}]->(b:PathTest {ns:$ns, id:'2'})",
      { ns },
    );
    const path = {
      nodes: [
        { ns, id: "1" },
        { ns, id: "2" },
      ],
      relationships: [{ w: 2 }],
    };
    const query = "MATCH p=(a:PathTest {ns:$ns})-[:REL]->(b:PathTest) RETURN p, [p] AS nested";
    expect((await g.runCypher(query, { ns })).rows).toEqual([{ p: path, nested: [path] }]);
    const zero = "MATCH p=(a:PathTest {ns:$ns, id:'1'})-[*0..0]->(b) RETURN p";
    expect((await g.runCypher(zero, { ns })).rows).toEqual([{ p: { nodes: [path.nodes[0]], relationships: [] } }]);
  });

  it.runIf(spec.name === "falkordb")("normalizes non-finite Cypher numbers", async () => {
    const g = fresh();
    const result = await g.runCypher(
      "RETURN 1.0/0.0 AS positive, -1.0/0.0 AS negative, 0.0/0.0 AS nan, " +
        "{values: [1.0/0.0, 0.0/0.0, 2.5]} AS nested",
    );
    expect(result.rows).toEqual([{ positive: null, negative: null, nan: null, nested: { values: [null, null, 2.5] } }]);
    expect(JSON.parse(JSON.stringify(result.rows))).toEqual(result.rows);
  });

  it.runIf(spec.name === "falkordb")("indexes the id of every label and merges by index", async () => {
    const name = uniqueNs("sg_index");
    const port = Number(process.env.SG_FALKOR_PORT ?? 6380);
    const store = new FalkorDBStore("localhost", port, { graph: name });
    const client = await FalkorDB.connect({ socket: { host: "localhost", port } });
    const graph = client.selectGraph(name);
    try {
      await store.initialize();
      await store.initialize();
      const { rows } = await store.runCypher("CALL db.indexes() YIELD label, properties RETURN label, properties");
      const indexed = rows.flatMap((row) => (row.properties as string[]).map((prop) => `${row.label}.${prop}`));
      const lookups = LOOKUP_INDEXES.map(([label, prop]) => `${label}.${prop}`);
      expect(indexed.sort()).toEqual([...LABELS.map((label) => `${label}.id`), ...lookups].sort());
      for (const label of LABELS) {
        const plan = await graph.explain(`UNWIND $rows AS row MERGE (n:${label} {id: row.id, ns: $ns})`, {
          params: { rows: [], ns: "x" },
        });
        expect(plan.collectOperations("Node By Index Scan"), plan.steps.join("\n")).toHaveLength(1);
      }
    } finally {
      await store.close();
      await graph.delete();
      await client.close();
    }
  });

  it.runIf(spec.name === "falkordb")("refuses a missing graph when read-only and creates nothing", async () => {
    const name = uniqueNs("sg_ro");
    const port = Number(process.env.SG_FALKOR_PORT ?? 6380);
    const store = new FalkorDBStore("localhost", port, { graph: name, read_only: true });
    const client = await FalkorDB.connect({ socket: { host: "localhost", port } });
    try {
      await expect(store.initialize()).rejects.toMatchObject({
        message: `FalkorDB has no graph '${name}'; read-only mode opens an existing store and never creates one`,
        code: "database_not_found",
        field: "database",
      });
      expect(await client.list()).not.toContain(name);
    } finally {
      await store.close();
      await client.close();
    }
  });
});
