import { expect, it } from "vitest";

import type { SelfGraph } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const SCHEMA = {
  relations: [
    {
      type: "WORKS_AT",
      aliases: ["EMPLOYED_AT"],
      synonyms: ["on the payroll of"],
      from: { types: ["Person"] },
      to: { types: ["Company"] },
    },
  ],
};
const FACT = "Ann -[WORKS_AT]-> Acme";
const BOTH = ["person:ann", "company:acme"];

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "by_type");
  const link = async (g: SelfGraph, type = "WORKS_AT", others: Array<[string, string]> = []): Promise<SelfGraph> => {
    for (const [name, kind] of [["Ann", "Person"], ["Acme", "Company"], ...others] as Array<[string, string]>)
      await g.entities.create(name, kind);
    await g.relations.create("person:ann", type, "company:acme");
    return g;
  };
  const seeds = async (g: SelfGraph, query: string, options: Parameters<SelfGraph["retrieve"]>[1] = {}) =>
    (await g.retrieve(query, options)).seeds.map((s) => s.id);

  it.each(["bfs", "dfs", "ppr"] as const)("retrieves a relation with no source from its type alone: %s", async (s) => {
    const g = await link(open());
    for (const query of ["WORKS_AT", "works at", "What WORKS_AT relationships are recorded?"]) {
      const result = await g.retrieve(query, { strategy: s });
      expect(
        result.seeds.map((x) => [x.id, x.score]),
        query,
      ).toEqual(BOTH.map((id) => [id, 1]));
      expect(result.reason, query).toBeNull();
      expect(result.context, query).toContain(FACT);
    }
    expect((await g.checkAnswerable("WORKS_AT")).verdict).toBe("answerable");
    expect((await g.retrieve("OWNS")).reason).toBe("no_seeds_matched");
  });

  it("finds the relation type beside a weak entity match", async () => {
    const g = await link(open(), "WORKS_AT", [["Water Works Museum", "Place"]]);
    const result = await g.retrieve("WORKS_AT");
    expect(result.seeds.map((s) => s.id)).toEqual(["place:water-works-museum", ...BOTH]);
    expect(result.context).toContain(FACT);
    expect(result.context).toContain("Water Works Museum");
    expect(await seeds(g, "WORKS_AT", { k: 1 })).toEqual(["place:water-works-museum"]);
  });

  it("does not reorder what other seeds reach", async () => {
    const others: Array<[string, string]> = [
      ["Water Works Museum", "Place"],
      ["Bob", "Person"],
      ["Cy", "Person"],
      ["Dee", "Person"],
    ];
    const g = await link(open(), "WORKS_AT", others);
    for (const [from, type, to] of [
      ["place:water-works-museum", "GUIDED_BY", "person:bob"],
      ["place:water-works-museum", "GUIDED_BY", "person:dee"],
      ["person:dee", "LIKES", "company:acme"],
      ["person:bob", "KNOWS", "person:cy"],
    ] as const)
      await g.relations.create(from, type, to);
    const { context, seeds: found } = await g.retrieve("WORKS_AT");
    expect(found.map((s) => s.id)).toEqual(["place:water-works-museum", ...BOTH]);
    const at = ["Bob -[KNOWS]-> Cy", "Dee -[LIKES]-> Acme", FACT].map((line) => context.indexOf(line));
    expect(at[0]).toBeGreaterThan(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  it("adds no relation type seeds when the query names or asks about an entity", async () => {
    const g = await link(open(), "WORKS_AT", [["Bob", "Person"]]);
    await g.relations.create("person:bob", "WORKS_AT", "company:acme");
    expect((await seeds(g, "who works where")).sort()).toEqual(["company:acme", "person:ann", "person:bob"]);
    expect(await seeds(g, "where does Ann work")).toEqual(["person:ann"]);
    await g.entities.create("Payment API", "Service");
    expect(await seeds(g, "who works on payments")).toEqual(["service:payment-api"]);
  });

  it("matches part of a relation type only when nothing else seeds", async () => {
    const g = await link(open(), "HAS_BILLING_OWNER");
    expect(await seeds(g, "owner")).toEqual(BOTH);
    expect((await g.checkAnswerable("owner")).verdict).toBe("answerable");
    expect(await seeds(g, "owner invoices")).toEqual([]);
    await g.entities.create("Owner Manual", "Book");
    expect(await seeds(g, "owner")).toEqual(["book:owner-manual"]);
  });

  it("matches an alias at every tier and a synonym from the synonyms tier", async () => {
    const g = await link(open({ schema: SCHEMA }));
    for (const [tier, found] of [
      ["bm25", []],
      ["synonyms", BOTH],
    ] as const) {
      expect(await seeds(g, "employed at", { seeds: tier })).toEqual(BOTH);
      expect(await seeds(g, "on the payroll of", { seeds: tier })).toEqual(found);
    }
  });

  it("caps relation type seeds and shares them between types", async () => {
    const g = open();
    const people = Array.from({ length: 30 }, (_, i) => i);
    await g.insert.facts({
      entities: [
        ...["Acme", "Globex"].map((name) => ({ type: "Company", name })),
        ...people.map((i) => ({ type: "Person", name: `P${i}` })),
      ],
      relations: people.flatMap((i) => [
        { from_entity: `person:p${i}`, type: "LEADS", to_entity: "company:acme" },
        { from_entity: `person:p${i}`, type: "OWNS", to_entity: "company:globex" },
      ]),
    });
    const found = await seeds(g, "who owns or leads");
    expect(found).toHaveLength(10);
    expect(found).toEqual(expect.arrayContaining(["company:acme", "company:globex"]));
    expect(await seeds(g, "who owns or leads", { k: 3 })).toHaveLength(3);
  });

  it("follows as_of", async () => {
    const g = await link(open());
    const [rel] = (await g.relations.list()).items;
    await g.relations.correct(rel!.id, { event_time: "2020-01-01" });
    await g.relations.end(rel!.id, { at: "2021-01-01" });
    expect(await seeds(g, "WORKS_AT", { as_of: "2020-06-01" })).toEqual(BOTH);
    expect(await seeds(g, "WORKS_AT", { as_of: "2019-06-01" })).toEqual([]);
    expect(await seeds(g, "WORKS_AT")).toEqual([]);
  });
}

await forEachStore("relation type seeds", suite);
