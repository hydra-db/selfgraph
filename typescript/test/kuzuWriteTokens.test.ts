import { statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { KuzuStore, type KuzuStoreOptions, SelfGraph } from "../src/index.js";
import { writeGeneration } from "../src/ops.js";
import { tempKuzu } from "./helpers.js";

const LABEL = "WriteGeneration";
const OLD = `${LABEL}3`;

async function on<T>(path: string, fn: (g: SelfGraph) => Promise<T>, options: KuzuStoreOptions = {}): Promise<T> {
  const g = new SelfGraph(new KuzuStore(path, { max_db_size: 2 ** 32, ...options }));
  try {
    await g.initialize();
    return await fn(g);
  } finally {
    await g.close();
  }
}

const add = (path: string, name: string) => on(path, (g) => g.entities.create(name, "Person"));

async function count(g: SelfGraph, table: string): Promise<unknown> {
  const query = `MATCH (n:${table}) WHERE n.label = $label RETURN count(*) AS n`;
  return (await (g.store as KuzuStore).runCypher(query, { label: LABEL })).rows[0].n;
}

async function pages<T>(of: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const page of of) out.push(page);
  return out;
}

/** Store a write token in the node table, as a write by a build before the token table does. */
async function oldWrite(g: SelfGraph): Promise<void> {
  await (g.store as KuzuStore).runCypher("CREATE (n:N {pk: $pk, id: $id, ns: $ns, label: $label, doc: $doc})", {
    pk: `${g.namespace}\x00${OLD}`,
    id: OLD,
    ns: g.namespace,
    label: LABEL,
    doc: JSON.stringify({ id: OLD, token: "0".repeat(32) }),
  });
}

/** Rebuild a file as builds before the token table left it, its tokens in the node table. */
async function storedAsNodes(path: string): Promise<void> {
  await add(path, "Ann");
  await on(path, async (g) => {
    await (g.store as KuzuStore).runCypher("DROP TABLE WriteGeneration");
    await oldWrite(g);
  });
}

describe("kuzu write token table", () => {
  it("does not rewrite the document column for small writes", async () => {
    const path = tempKuzu("selfgraph-ts-tokens-");
    await on(path, (g) =>
      g.insert.facts({
        entities: Array.from({ length: 1000 }, (_, i) => ({
          type: "Service",
          name: `s${i}`,
          properties: { doc: "x".repeat(4000) },
        })),
      }),
    );
    await add(path, "first");
    const before = statSync(path).size;
    for (let i = 0; i < 8; i++) await add(path, `p${i}`);
    expect(statSync(path).size - before).toBeLessThan(2_000_000);
  });

  it("stores the tokens of a write outside the node table and clears them on a drop", async () => {
    await on(tempKuzu("selfgraph-ts-tokens-"), async (g) => {
      const other = new SelfGraph(g.store, { namespace: "other" });
      await other.entities.create("Bob", "Person");
      const kept = await writeGeneration(g.store, "other");
      const seen = new Set<string | null>();
      for (let i = 0; i < 3; i++) {
        await g.entities.create(`p${i}`, "Person");
        seen.add(await writeGeneration(g.store, g.namespace));
      }
      expect(seen.size).toBe(3);
      expect(seen).not.toContain(null);
      expect(await count(g, "N")).toBe(0);
      await g.dropNamespace();
      expect(await writeGeneration(g.store, g.namespace)).toBeNull();
      expect(await writeGeneration(g.store, "other")).toBe(kept);
      expect(await count(g, LABEL)).toBe(kept?.split(" ").length);
    });
  });

  it("reads token rows the same through every node read", async () => {
    await on(tempKuzu("selfgraph-ts-tokens-"), async (g) => {
      const store = g.store as KuzuStore;
      const ns = g.namespace;
      const rows = [1, 2].map((i) => ({ id: `${LABEL}${i}`, token: String(i).repeat(32) }));
      const [first, second] = rows.map((row) => row.id);
      await store.upsertNodes(
        ns,
        LABEL,
        rows.map((row) => [row.id, row]),
      );
      expect(await count(g, LABEL)).toBe(2);
      expect(await store.matchNodes(ns, LABEL)).toEqual(rows);
      expect(await store.matchNodes(ns, LABEL, { equals: { token: "2".repeat(32) } })).toEqual(rows.slice(1));
      expect(await pages(store.iterNodes(ns, LABEL))).toEqual([rows]);
      expect(await store.getNode(ns, LABEL, first)).toEqual(rows[0]);
      expect(await store.nodeExists(ns, LABEL, first)).toBe(true);
      expect(await store.nodesExist(ns, LABEL, [first, second, "x"])).toEqual(new Set([first, second]));
      expect(await store.countNodesByNs(LABEL)).toEqual(new Map([[ns, 2]]));
      await store.deleteNodes(ns, LABEL, [first]);
      expect(await store.matchNodes(ns, LABEL)).toEqual(rows.slice(1));
    });
  });

  it("changes the token of an upgraded file that an older build wrote to", async () => {
    const path = tempKuzu("selfgraph-ts-tokens-");
    await storedAsNodes(path);
    const held = await on(path, async (g) => {
      const token = await writeGeneration(g.store, g.namespace);
      await oldWrite(g);
      return token;
    });
    await on(path, async (g) => {
      const moved = await writeGeneration(g.store, g.namespace);
      expect(moved).not.toBe(held);
      expect(moved?.startsWith(`${OLD}=`)).toBe(true);
      expect([await count(g, "N"), await count(g, LABEL)]).toEqual([0, 1]);
    });
  });

  it("moves tokens out of the node table of an older file and changes them on a write", async () => {
    const path = tempKuzu("selfgraph-ts-tokens-");
    await storedAsNodes(path);
    await on(path, async (g) => {
      const held = await writeGeneration(g.store, g.namespace);
      expect(held).toMatch(new RegExp(`^${OLD}=`));
      expect([await count(g, "N"), await count(g, LABEL)]).toEqual([0, 1]);
      await g.entities.create("Bob", "Person");
      expect(await writeGeneration(g.store, g.namespace)).not.toBe(held);
      expect((await g.search("bob ann")).hits.map((h) => h.entity?.name).sort()).toEqual(["Ann", "Bob"]);
      await g.dropNamespace();
      expect([await count(g, "N"), await count(g, LABEL)]).toEqual([0, 0]);
    });
  });

  it("reads tokens in the node table of an older file opened read-only", async () => {
    const path = tempKuzu("selfgraph-ts-tokens-");
    await storedAsNodes(path);
    const read = async (g: SelfGraph) => {
      expect(await writeGeneration(g.store, g.namespace)).toBe(`${OLD}=${"0".repeat(32)}`);
      expect((await g.search("ann")).hits.map((h) => h.entity?.name)).toEqual(["Ann"]);
    };
    await on(path, read, { read_only: true });
  });
});
