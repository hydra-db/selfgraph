import { expect, it, vi } from "vitest";

import { type Entity, SelfGraph } from "../src/index.js";
import { indexScores, seedDocument, tokens } from "../src/retrieval.js";
import * as seedScan from "../src/seedScan.js";
import { forEachStore, freshGraphs, storedEntity } from "./helpers.js";

const WORDS = "card cards charge charging ann acme billing x q río 東京 payments pay".split(" ");
const TYPES = ["Person", "Company", "Function"];

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function name(rng: () => number): string {
  return Array.from({ length: 1 + Math.floor(rng() * 3) }, () => pick(rng, WORDS)).join(" ");
}

type EntityInput = { type: string; name: string; aliases?: string[]; properties?: Record<string, string | number> };

function entity(rng: () => number, i: number): EntityInput {
  const out: EntityInput = {
    type: pick(rng, TYPES),
    name: rng() < 0.8 ? `${name(rng)} ${i}` : pick(rng, WORDS),
  };
  if (rng() < 0.3) out.aliases = [name(rng)];
  if (rng() < 0.3) out.properties = { note: name(rng), size: 1 + Math.floor(rng() * 9) };
  return out;
}

it("matches the entry loop's seed ids and exact scores for random queries and filters", () => {
  const rng = random(11);
  const entries = Array.from({ length: 120 }, (_, i) =>
    seedDocument(storedEntity({ ...entity(rng, i), id: String(i), source_count: i % 7 })),
  );
  entries.push(seedDocument(storedEntity({ id: "holder", type: "Person", name: "cardholder" })));
  const lookup = vi.spyOn(seedScan, "lookupSeeds");
  try {
    for (let i = 0; i < 200; i++) {
      const query = tokens(`${name(rng)} ${pick(rng, WORDS)}`);
      const exact = new Set([...query].filter((t) => t.length < 3 && rng() < 0.5));
      const filters = [
        null,
        seedScan.typeKeep((type) => type, new Set([pick(rng, TYPES)])),
        (e: Entity) => e.name.length % 2 === 0,
      ];
      const keep = pick(rng, filters);
      const scores = () => indexScores(entries, query, exact, keep).map(([e, score]) => [e.id, score]);
      const fast = scores();
      expect(lookup.mock.results.at(-1)?.value).toBeTruthy();
      lookup.mockReturnValueOnce(null);
      expect(scores()).toEqual(fast);
    }
  } finally {
    lookup.mockRestore();
  }
});

it("scans entries when a folded document contains NUL", () => {
  const doc = seedDocument(storedEntity({ id: "a", type: "Person", name: "Ann" }));
  doc[1] = "a\0cardholder";
  const entries = [doc];
  expect(seedScan.lookupSeeds(entries, new Set(), new Set(), ["card"], null)).toBeNull();
  expect(indexScores(entries, new Set(["card"]), new Set(), null).map(([e]) => e.id)).toEqual(["a"]);
});

type Access = { seedIndex: unknown };

async function reads(g: SelfGraph, queries: string[]): Promise<unknown[]> {
  const out: unknown[] = [];
  for (const [i, query] of queries.entries()) {
    out.push(await g.search(query, { k: 5 }));
    out.push(await g.search(query, { types: [TYPES[i % 3]!], kinds: ["entity"], k: 3 }));
    out.push(await g.retrieve(query, { k: 4, depth: 1 }));
    out.push(await g.search(query, { as_of: "2999-01-01" }));
  }
  return JSON.parse(JSON.stringify(out));
}

async function compare(g: SelfGraph, rng: () => number): Promise<void> {
  const queries = Array.from({ length: 4 }, () => name(rng));
  const cached = await reads(g, queries);
  const access = (g as unknown as { graph: Access }).graph;
  const index = access.seedIndex;
  access.seedIndex = null;
  try {
    expect(await reads(g, queries)).toEqual(cached);
  } finally {
    access.seedIndex = index;
  }
}

await forEachStore("seed index", (spec) => {
  const open = freshGraphs(spec, "seedindex");

  it("matches the full scan across writes from this and another graph", async () => {
    const rng = random(7);
    const g = open({ resolver: "exact" });
    const other = new SelfGraph(g.store, { namespace: g.namespace, resolver: "exact" });
    await g.insert.facts({ entities: Array.from({ length: 60 }, (_, i) => entity(rng, i)) });
    const ids = (await g.entities.list({ limit: 100 })).items.map((e) => e.id);
    const relations = Array.from({ length: 40 }, () => ({
      from_entity: pick(rng, ids),
      type: "KNOWS",
      to_entity: pick(rng, ids),
    }));
    await g.insert.facts({ relations });
    await compare(g, rng);
    const before = JSON.stringify(await g.search("charge card"));
    await g.entities.update(ids[0]!, { name: "charge card billing", aliases: ["acme pay"] });
    await other.insert.facts({ entities: Array.from({ length: 10 }, (_, i) => entity(rng, 60 + i)) });
    await compare(g, rng);
    await other.entities.delete(ids[1]!);
    await g.entities.merge(ids[2]!, ids[3]!);
    await compare(g, rng);
    await other.entities.update(ids[4]!, { properties: { note: "río 東京 payments" } });
    await compare(g, rng);
    expect(JSON.stringify(await g.search("charge card"))).not.toBe(before);
  });

  it("reads the entities once per write", async () => {
    const g = open({ resolver: "exact" });
    const other = new SelfGraph(g.store, { namespace: g.namespace, resolver: "exact" });
    await g.insert.facts({
      entities: [
        { type: "Person", name: "Ann" },
        { type: "Company", name: "Acme" },
      ],
    });
    const store = g.store as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>;
    const scans: string[] = [];
    for (const method of ["iterNodes", "matchNodes"]) {
      const original = store[method]?.bind(g.store);
      if (original === undefined) continue;
      store[method] = (...args: unknown[]) => {
        const options = args[2] as Record<string, unknown> | undefined;
        if (args[1] === "Entity" && (method === "iterNodes" || (options !== undefined && "id_gt" in options)))
          scans.push(method);
        return original(...args);
      };
    }
    const first = await g.search("ann");
    await g.retrieve("acme");
    await g.search("acme", { types: ["Company"] });
    expect(scans).toHaveLength(1);
    first.hits[0]!.entity!.aliases.push("changed");
    expect((await g.search("ann")).hits[0]!.entity!.aliases).toEqual([]);
    await other.insert.facts({ entities: [{ type: "Person", name: "Annie Ann" }] });
    expect((await g.search("ann")).hits.map((h) => h.id)).toEqual(["person:ann", "person:annie-ann"]);
    expect(scans).toHaveLength(2);
  });
  it("sees a write cut off after its data landed", async () => {
    const g = open({ resolver: "exact" });
    const other = new SelfGraph(g.store, { namespace: g.namespace, resolver: "exact" });
    await g.insert.facts({ entities: [{ type: "Person", name: "Ann" }] });
    expect(await g.store.matchNodes(g.namespace, "WriteGeneration")).not.toEqual([]);
    expect((await g.search("zeb")).hits).toEqual([]);
    const store = g.store as unknown as { createEdges: (...args: unknown[]) => Promise<void> };
    const original = store.createEdges;
    store.createEdges = async () => {
      throw new Error("cut off");
    };
    try {
      await other.insert
        .facts({
          entities: [
            { type: "Person", name: "Zeb" },
            { type: "Person", name: "Bob" },
          ],
          relations: [{ from_entity: "person:zeb", type: "KNOWS", to_entity: "person:bob" }],
        })
        .catch(() => undefined);
    } finally {
      store.createEdges = original;
    }
    const fresh = new SelfGraph(g.store, { namespace: g.namespace, resolver: "exact" });
    expect(JSON.stringify(await g.search("zeb"))).toBe(JSON.stringify(await fresh.search("zeb")));
  });

  it("drops the write tokens with the namespace", async () => {
    const g = open({ resolver: "exact" });
    const other = new SelfGraph(g.store, { namespace: g.namespace, resolver: "exact" });
    await g.insert.facts({ entities: [{ type: "Person", name: "Ann" }] });
    expect((await g.search("ann")).hits.map((h) => h.id)).toEqual(["person:ann"]);
    expect(await g.store.matchNodes(g.namespace, "WriteGeneration")).not.toEqual([]);
    await other.dropNamespace();
    expect(await g.store.matchNodes(g.namespace, "WriteGeneration")).toEqual([]);
    expect((await g.search("ann")).hits).toEqual([]);
  });
});
