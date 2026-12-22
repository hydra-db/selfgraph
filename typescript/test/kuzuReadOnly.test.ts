import { describe, expect, it } from "vitest";
import { KuzuStore, SelfGraph } from "../src/index.js";
import { tempKuzu } from "./helpers.js";

const FACTS = {
  entities: [
    { id: "person:ann", type: "Person", name: "Ann" },
    { id: "company:acme", type: "Company", name: "Acme" },
  ],
  relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme" }],
};

async function built(prefix: string): Promise<string> {
  const path = tempKuzu(prefix);
  const g = new SelfGraph(new KuzuStore(path));
  await g.initialize();
  await g.insert.facts(FACTS);
  await g.close();
  return path;
}

async function dropKeyTable(path: string, table = "K"): Promise<void> {
  const mod = await import("kuzu");
  const kuzu = (mod.default ?? mod) as {
    Database: new (path: string) => { close(): Promise<void> };
    Connection: new (
      db: unknown,
    ) => { init(): Promise<void>; query(q: string): Promise<unknown>; close(): Promise<void> };
  };
  const db = new kuzu.Database(path);
  const conn = new kuzu.Connection(db);
  await conn.init();
  await conn.query(`DROP TABLE ${table}`);
  await conn.close();
  await db.close();
}

describe("kuzu read-only open", () => {
  it("reads relation history from a graph stored before the edge key table", async () => {
    const path = await built("selfgraph-ts-ro-edge-");
    await dropKeyTable(path, "E");
    const g = new SelfGraph(new KuzuStore(path, { read_only: true }));
    try {
      await g.initialize();
      const rel = (await g.relations.list()).items[0];
      expect((await g.relations.get(rel.id))?.type).toBe("WORKS_AT");
      expect(await g.relations.versions(rel.id)).toHaveLength(1);
    } finally {
      await g.close();
    }
  });
});
