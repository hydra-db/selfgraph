import { expect, it } from "vitest";
import type { SelfGraph } from "../src/index.js";
import { forEachStore, freshGraphs } from "./helpers.js";

type Values = [string | null, string | null];

const MINE: Values = ["why", "tool:pg"];
const THEIRS: Values = ["SECRET", "tool:kv"];
const NOTHING: Values = [null, null];

const stating = ([summary, outcome_entity]: Values, names: string[] = []) => ({
  entities: [{ type: "Person", name: "Ann" }, ...["Redis", ...names].map((name) => ({ type: "Tool", name }))],
  decisions: [{ title: "Pick db", actor_entity: "person:ann", summary, rationale: summary, outcome_entity }],
});

async function valuesOf(g: SelfGraph): Promise<unknown[]> {
  const [d] = (await g.decisions.list()).items;
  expect(d!.rationale).toEqual(d!.summary);
  return [d!.summary, d!.outcome_entity];
}

const source = (id: string | null) => (id === null ? {} : { source_id: id });

await forEachStore("erase of a shared decision (#1976)", (store) => {
  const open = freshGraphs(store, "shareddec");
  const facts = {
    bare: stating(NOTHING),
    full: stating(MINE, ["Pg"]),
    secret: stating(THEIRS, ["Kv"]),
    older: stating(["SECRET-0", null]),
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
      const { context } = await g.retrieve("why did Ann pick db");
      if (expected !== THEIRS) expect(context, name).not.toContain("SECRET");
    }
  });

  it("keeps a hand edit", async () => {
    for (const [made, back] of [
      [null, ["edited", null]],
      ["a", MINE],
    ] as const) {
      const g = open();
      await g.insert.facts(facts.full, source(made));
      await g.insert.facts(facts.secret, { source_id: "b" });
      const [d] = (await g.decisions.list()).items;
      await g.decisions.update(d!.id, { summary: "edited", rationale: "edited", clear: ["outcome_entity"] });
      await g.insert.facts(facts.secret, { source_id: "b", event_time: "2020-01-01" });
      await g.sources.erase("b");
      expect(await valuesOf(g), String(made)).toEqual(back);
    }
  });

  it("follows its outcome entity through a merge and a rename", async () => {
    for (const [name, outcome] of [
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
      expect((await g.decisions.list()).items[0]!.outcome_entity, name).toBe(outcome);
      await g.sources.erase("b");
      expect(await valuesOf(g), name).toEqual(NOTHING);
    }
  });
});
