import { expect, it } from "vitest";
import type { SelfGraph } from "../src/index.js";
import { forEachStore, freshGraphs } from "./helpers.js";

type Values = [number | null, string | null, string | null];

const MINE: Values = [0.2, "tool:pg", "mine"];
const THEIRS: Values = [1, "tool:kv", "SECRET"];
const NOTHING: Values = [null, null, null];

const stating = ([strength, about_entity, note]: Values, names: string[] = []) => ({
  entities: [{ type: "Person", name: "Ann" }, ...["Redis", ...names].map((name) => ({ type: "Tool", name }))],
  preferences: [
    {
      subject_entity: "person:ann",
      key: "db",
      value_entity: "tool:redis",
      strength,
      about_entity,
      properties: note ? { note } : {},
    },
  ],
});

async function valuesOf(g: SelfGraph): Promise<unknown[]> {
  const [p] = (await g.preferences.list()).items;
  return [p!.strength, p!.about_entity, p!.properties.note ?? null];
}

const source = (id: string | null) => (id === null ? {} : { source_id: id });

await forEachStore("erase of a shared preference (#1976)", (store) => {
  const open = freshGraphs(store, "sharedpref");
  const facts = {
    bare: stating(NOTHING),
    full: stating(MINE, ["Pg"]),
    secret: stating(THEIRS, ["Kv"]),
    older: stating([0.5, null, null]),
  };

  it("takes back what only the erased source said", async () => {
    const cases: Array<[Array<string | null>, Array<keyof typeof facts>, Values]> = [
      [["a", "b"], ["bare", "secret"], NOTHING],
      [["b", "a"], ["secret", "bare"], NOTHING],
      [["a", "b"], ["full", "secret"], MINE],
      [["b", "a"], ["secret", "full"], MINE],
      [[null, "b"], ["full", "secret"], MINE],
      [["b", null], ["secret", "full"], MINE],
      [["a", "b"], ["secret", "secret"], THEIRS],
      [["a", "b", "b"], ["full", "older", "secret"], MINE],
    ];
    for (const [writers, stated, expected] of cases) {
      const g = open();
      const name = `${writers} ${stated}`;
      for (const [i, id] of writers.entries()) await g.insert.facts(facts[stated[i]!], source(id));
      const plan = await g.sources.erase("b", { dry_run: true });
      const done = await g.sources.erase("b");
      expect(await valuesOf(g), name).toEqual(expected);
      expect(plan.erased, name).toEqual(done.erased);
      const left = (await g.entities.list()).items.map((e) => e.id);
      expect(left.includes("tool:kv"), name).toBe(expected === THEIRS);
      const history = JSON.stringify(await g.preferences.versions((await g.preferences.list()).items[0]!.id));
      if (expected !== THEIRS) expect(history, name).not.toContain("SECRET");
    }
  });

  it("keeps a hand edit", async () => {
    for (const [made, back] of [
      [null, [0.4, null, "edited"]],
      ["a", MINE],
    ] as const) {
      const g = open();
      await g.insert.facts(facts.full, source(made));
      await g.insert.facts(facts.secret, { source_id: "b" });
      const [p] = (await g.preferences.list()).items;
      await g.preferences.update(p!.id, { strength: 0.4, properties: { note: "edited" }, clear: ["about_entity"] });
      await g.insert.facts(facts.secret, { source_id: "b", event_time: "2020-01-01" });
      await g.sources.erase("b");
      expect(await valuesOf(g), String(made)).toEqual(back);
    }
  });

  it("follows the entity it is about through a merge and a rename", async () => {
    for (const [name, about] of [
      ["merge", "tool:store"],
      ["unmerge", "tool:kv"],
      ["rename", "system:kv"],
    ] as const) {
      const g = open();
      await g.insert.facts({ entities: [{ type: "Tool", name: "Store" }] }, { source_id: "c" });
      await g.insert.facts(facts.bare, { source_id: "a" });
      await g.insert.facts(facts.secret, { source_id: "b" });
      if (name === "rename") await g.maintenance.renameType("Tool", "System", { dry_run: false });
      else {
        const [merge] = (await g.entities.merge("tool:store", "tool:kv")).merges;
        if (name === "unmerge") await g.entities.unmerge(merge!.id);
      }
      expect((await g.preferences.list()).items[0]!.about_entity, name).toBe(about);
      await g.sources.erase("b");
      expect(await valuesOf(g), name).toEqual(NOTHING);
    }
  });
});
