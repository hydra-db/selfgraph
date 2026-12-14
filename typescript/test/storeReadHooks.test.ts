import { expect, it } from "vitest";

import { unsupportedRead } from "../src/errors.js";
import { type GraphStore, markPartial, SelfGraph } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const FACTS = {
  entities: [
    { type: "Person", name: "Ann" },
    { type: "Company", name: "Acme" },
    { type: "Company", name: "Acme Labs" },
  ],
  relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme" }],
};

/**
 * Wrap a store with a seedCandidates read over some ids, or a matchEdges that marks every read partial.
 *
 * @param store (GraphStore): the store to wrap.
 * @param hooks ({ candidates?: string[]; partial?: boolean }): the candidate ids, and whether reads are partial.
 * @return ({ store: GraphStore; asked: string[][] }): the wrapped store and the terms each seed read got.
 */
function hooked(store: GraphStore, hooks: { candidates?: string[]; partial?: boolean }) {
  const asked: string[][] = [];
  const extra: Record<string, unknown> = {
    matchEdges: async (...args: Parameters<GraphStore["matchEdges"]>) => {
      if (hooks.partial) markPartial();
      return store.matchEdges(...args);
    },
  };
  if (hooks.candidates) {
    extra.seedCandidates = async (ns: string, terms: readonly string[]) => {
      asked.push([...terms]);
      return Promise.all(hooks.candidates!.map(async (id) => (await store.getNode(ns, "Entity", id))!));
    };
  }
  const wrapped = new Proxy(store, {
    get: (target, prop, receiver) => {
      if (typeof prop === "string" && prop in extra) return extra[prop];
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { store: wrapped, asked };
}

function suite(spec: StoreSpec): void {
  const fresh = freshGraphs(spec, "hooks");

  async function graph(hooks: { candidates?: string[]; partial?: boolean }) {
    const base = fresh();
    await base.insert.facts(FACTS);
    const { store, asked } = hooked(base.store, hooks);
    return { g: new SelfGraph(store, { namespace: base.namespace }), asked };
  }

  it("a store with seedCandidates seeds only from them", async () => {
    const { g, asked } = await graph({ candidates: ["company:acme-labs"] });
    const result = await g.retrieve("who works at Acme");
    expect(result.seeds.map((s) => s.id)).toEqual(["company:acme-labs"]);
    expect(asked).toEqual([["acme", "works"]]);
    expect((await g.retrieve("nobody here")).reason).toBe("no_seeds_matched");
  });

  it("seedCandidates gets accented query words as written too", async () => {
    const { g, asked } = await graph({ candidates: [] });
    await g.retrieve("José Müller");
    await g.retrieve("Jose Muller");
    expect(asked).toEqual([
      ["jose", "josé", "muller", "müller"],
      ["jose", "muller"],
    ]);
  });

  it("a read a store cut short marks each walk result truncated", async () => {
    const { g } = await graph({ partial: true });
    expect((await g.retrieve(null, { entity_ids: ["person:ann"] })).truncated).toBe(true);
    expect((await g.neighbors("person:ann")).truncated).toBe(true);
    const path = await g.findPath("person:ann", "company:acme");
    expect([path.found, path.truncated]).toEqual([true, true]);
  });

  it("a complete read leaves truncated out of the retrieve and path output", async () => {
    const { g, asked } = await graph({ candidates: ["person:ann"] });
    expect("truncated" in (await g.retrieve("Ann"))).toBe(false);
    expect(asked).toEqual([["ann"]]);
    expect("truncated" in (await g.findPath("person:ann", "company:acme"))).toBe(false);
    expect((await g.neighbors("person:ann")).truncated).toBe(false);
  });

  it("findPath holds when a cut read lets the searches meet early", async () => {
    const base = fresh();
    const people = ["ann", "bob", "carl", "dave"];
    await base.insert.facts({
      entities: [{ type: "Company", name: "Acme" }, ...people.map((p) => ({ type: "Person", name: p }))],
      relations: people.map((p) => ({ from_entity: `person:${p}`, type: "WORKS_AT", to_entity: "company:acme" })),
    });
    const inner = base.store;
    const cut = new Proxy(inner, {
      get: (target, prop, receiver) => {
        if (prop === "matchEdges") {
          return async (...args: Parameters<GraphStore["matchEdges"]>) => {
            const rows = await inner.matchEdges(...args);
            if (!args[1].to_in?.includes("company:acme")) return rows;
            markPartial();
            return rows.filter((r) => r.from_id !== "person:bob");
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const path = await new SelfGraph(cut, { namespace: base.namespace }).findPath("person:ann", "person:bob");
    expect([path.found, path.truncated]).toEqual([true, true]);
    expect(path.steps.map((s) => [s.direction, s.entity.id])).toEqual([
      ["out", "company:acme"],
      ["in", "person:bob"],
    ]);
  });

  it("readiness lints the name indexes a store reports with or without full scans", async () => {
    const indexes = [6, 5, 4, 3, 2, 1].map(
      (i) => `CREATE INDEX "t${i}_name_trgm" ON "s"."t${i}" USING gin ("name" gin_trgm_ops);`,
    );
    const issue = { code: "missing_trgm_index", count: 6, sample: [...indexes].sort().slice(0, 5) };
    const base = fresh();
    await base.insert.facts(FACTS);
    const inner = base.store;
    for (const scans of [true, false]) {
      const unindexed = new Proxy(inner, {
        get: (target, prop, receiver) => {
          if (prop === "missingNameIndexes") return async () => indexes;
          if (prop === "matchNodes" && !scans) {
            return async (...args: Parameters<GraphStore["matchNodes"]>) => {
              if (!args[2]?.any_of) throw unsupportedRead("list every entity");
              return inner.matchNodes(...args);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const ready = await new SelfGraph(unindexed, { namespace: base.namespace }).readiness();
      expect([ready.ready, ready.reachable, Object.keys(ready.counts).length > 0]).toEqual([true, true, scans]);
      expect(ready.lint.at(-1)).toEqual(issue);
      expect(ready.lint.slice(0, -1).map((i) => i.code)).toEqual(scans ? ["orphan_entity", "unsupported_fact"] : []);
    }
  });

  it("readiness reports a store that refuses full scans as reachable", async () => {
    const base = fresh();
    const inner = base.store;
    const noScans = new Proxy(inner, {
      get: (target, prop, receiver) => {
        if (prop === "matchNodes") {
          return async (...args: Parameters<GraphStore["matchNodes"]>) => {
            if (!args[2]?.any_of) throw unsupportedRead("list every entity");
            return inner.matchNodes(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const ready = await new SelfGraph(noScans, { namespace: base.namespace }).readiness();
    expect([ready.ready, ready.reachable, ready.counts]).toEqual([true, true, {}]);
    expect(ready.error?.startsWith("the postgres store cannot list every entity")).toBe(true);
  });
}

await forEachStore("store read hooks", suite);
