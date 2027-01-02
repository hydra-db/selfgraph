import { expect, it } from "vitest";

import type { DuplicateEntitiesOptions, EntityInput, SelfGraph } from "../src/index.js";
import { scanSplits } from "../src/maintenance.js";
import type { GraphPrimitives } from "../src/protocols.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const [JANE, JD] = ["person:jane-doe", "person:jd"];

/**
 * Build person inputs whose ids are their lowercase names.
 *
 * @param rows (Array<[string, string[], Record<string, string>?]>): each name, aliases, and external ids.
 * @return (EntityInput[]): the entity inputs.
 */
function people(...rows: Array<[string, string[], Record<string, string>?]>): EntityInput[] {
  return rows.map(([name, aliases, external_ids = {}]) => ({
    id: `person:${name.toLowerCase()}`,
    type: "Person",
    name,
    aliases,
    external_ids,
  }));
}

/**
 * List the duplicate groups as [entities, reason].
 *
 * @param g (SelfGraph): the graph.
 * @param options (DuplicateEntitiesOptions): the finder options.
 * @return (Promise<Array<[string[], string]>>): the groups.
 */
async function groups(g: SelfGraph, options: DuplicateEntitiesOptions = {}): Promise<Array<[string[], string]>> {
  return (await g.maintenance.duplicateEntities(options)).map((d) => [d.entities, d.reason]);
}

/**
 * Merge two stored entities by hand and undo it.
 *
 * @param g (SelfGraph): the graph.
 * @param a (string): the surviving entity id.
 * @param b (string): the absorbed entity id.
 * @return (Promise<void>): nothing.
 */
async function split(g: SelfGraph, a: string, b: string): Promise<void> {
  await g.entities.unmerge((await g.entities.merge(a, b)).merges[0]!.id);
}

/**
 * Store two people whom the resolver merges by alias, and split them.
 *
 * @param g (SelfGraph): an empty graph.
 * @return (Promise<SelfGraph>): the graph.
 */
async function splitByAlias(g: SelfGraph): Promise<SelfGraph> {
  await g.insert.facts({ entities: [{ type: "Person", name: "Jane Doe", aliases: ["JD"] }] }, { source_id: "a" });
  await g.insert.facts({ entities: [{ type: "Person", name: "JD" }] }, { source_id: "b" });
  const [live] = (await g.entities.merges(JANE)).items;
  await g.entities.unmerge(live!.id);
  return g;
}

/**
 * Run the cleanup loop docs/maintenance.md shows.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<void>): nothing.
 */
async function cleanUp(g: SelfGraph): Promise<void> {
  for (const { entities } of await g.maintenance.duplicateEntities({ threshold: 1 })) {
    const [survivor, ...rest] = entities;
    for (const absorbed of rest) await g.entities.merge(survivor!, absorbed);
  }
}

/**
 * List every entity id.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<string[]>): the ids, in order.
 */
async function idsOf(g: SelfGraph): Promise<string[]> {
  return (await g.entities.list({ limit: 1000 })).items.map((e) => e.id);
}

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "split");

  it("#2376 the cleanup loop keeps a split pair apart", async () => {
    const g = await splitByAlias(open());
    expect(await groups(g)).toEqual([]);
    await cleanUp(g);
    expect(await idsOf(g)).toEqual([JANE, JD]);
  });

  it("#2376 a split pair does not count toward limit", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts({ entities: people(["A", ["Nick"]], ["B", ["Nick"]], ["C", ["Dusty"]], ["D", ["Dusty"]]) });
    await split(g, "person:a", "person:b");
    expect(await groups(g, { limit: 1 })).toEqual([[["person:c", "person:d"], "alias"]]);
  });

  it.each(["person:a", "person:b"])("#2376 a third match joins the side it matches best: %s", async (partner) => {
    const left = partner === "person:a" ? "person:b" : "person:a";
    const g = open({ resolver: "exact" });
    const crm = (name: string) => (["person:c", partner].includes(`person:${name.toLowerCase()}`) ? { crm: "1" } : {});
    await g.insert.facts({ entities: people(...["A", "B", "C"].map((n) => [n, ["Nick"], crm(n)] as never)) });
    await split(g, "person:a", "person:b");
    expect(await groups(g)).toEqual([[[partner, "person:c"], "external_id"]]);
    await cleanUp(g);
    expect(await idsOf(g)).toEqual([partner, left].sort());
    expect(await groups(g)).toEqual([]);
  });

  it("#2376 an equal third match joins the first side by id", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts({ entities: people(["A", ["Nick"]], ["B", ["Nick"]], ["C", ["Nick"]]) });
    await split(g, "person:b", "person:a");
    expect(await groups(g)).toEqual([[["person:a", "person:c"], "alias"]]);
  });

  it.each(["person:a", "person:b"])("#2376 a split follows a side merged into others: %s", async (absorbed) => {
    const first = absorbed === "person:a";
    const g = open({ resolver: "exact" });
    await g.insert.facts({
      entities: people(["A", ["Nick"]], ["B", ["Nick"]], ["C", ["Nick"]], ["D", ["Nick"]]),
    });
    await split(g, "person:a", "person:b");
    const one = (await g.entities.merge("person:c", absorbed)).merges[0]!;
    expect(await groups(g)).toEqual([[[first ? "person:b" : "person:a", "person:d"], "alias"]]);
    const two = (await g.entities.merge("person:d", "person:c")).merges[0]!;
    expect(await groups(g)).toEqual([]);
    await g.entities.unmerge(two.id);
    await g.entities.unmerge(one.id);
    expect((await groups(g)).map(([ids]) => ids)).toEqual(
      first
        ? [
            ["person:a", "person:d"],
            ["person:b", "person:c"],
          ]
        : [
            ["person:a", "person:c"],
            ["person:b", "person:d"],
          ],
    );
  });

  it("#2376 a pair split again stays apart", async () => {
    const g = await splitByAlias(open());
    await split(g, JANE, JD);
    expect(await groups(g)).toEqual([]);
    await split(g, JD, JANE);
    expect(await groups(g)).toEqual([]);
  });

  it("#2376 a split after an older live merge of the pair still holds", async () => {
    const g = await splitByAlias(open());
    await g.entities.merge(JD, JANE);
    await g.entities.create("Jane Doe", "Person", { id: JANE, aliases: ["JD"] });
    expect(await groups(g)).toEqual([[[JANE, JD], "alias"]]);
    await split(g, JANE, JD);
    expect(await groups(g)).toEqual([]);
  });

  it("#2376 a split stays with an entity created again after a merge absorbed it", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts({ entities: people(["A", ["Nick"]], ["B", ["Nick"]], ["C", ["Nick"]]) });
    await g.entities.merge("person:c", "person:a");
    await g.entities.create("A", "Person", { id: "person:a", aliases: ["Nick"] });
    await split(g, "person:a", "person:b");
    expect(await groups(g)).toEqual([[["person:a", "person:c"], "alias"]]);
  });

  it.each([JANE, JD])("#2376 a split ends when one side is deleted: %s", async (eid) => {
    const g = await splitByAlias(open());
    expect(await groups(g)).toEqual([]);
    await g.entities.delete(eid);
    await g.entities.create(eid === JANE ? "Jane Doe" : "JD", "Person", {
      id: eid,
      aliases: eid === JANE ? ["JD"] : [],
    });
    expect(await groups(g)).toEqual([[[JANE, JD], "alias"]]);
  });

  it("#2376 a split survives renameType and its record names the new ids", async () => {
    const g = await splitByAlias(open());
    await g.maintenance.renameType("Person", "Human", { dry_run: false });
    expect(await groups(g)).toEqual([]);
    const [record] = (await g.entities.merges("human:jane-doe")).items;
    expect([record!.survivor_id, record!.absorbed_id]).toEqual(["human:jane-doe", "human:jd"]);
    await g.entities.delete("human:jd");
    await g.entities.create("JD", "Human");
    expect(await groups(g)).toEqual([[["human:jane-doe", "human:jd"], "alias"]]);
  });

  const moves: Array<string[] | null> = [null, [JANE, JD], [JD, JANE]];
  it.each(moves.flatMap((ids) => [JANE, JD].map((absorbed) => ({ ids, absorbed }))))(
    "#2376 a split that a merge ended stays ended through new types: $ids, $absorbed",
    async ({ ids, absorbed }) => {
      const g = await splitByAlias(open());
      const live = (await g.entities.merge(absorbed === JD ? JANE : JD, absorbed)).merges[0]!;
      await g.entities.create(absorbed === JANE ? "Jane Doe" : "JD", "Person", {
        id: absorbed,
        aliases: absorbed === JANE ? ["JD"] : [],
      });
      expect(await groups(g)).toEqual([[[JANE, JD], "alias"]]);
      for (const [old, type] of [
        ["person", "human"],
        ["human", "member"],
      ] as const) {
        if (ids === null) await g.maintenance.renameType(old, type, { dry_run: false });
        else for (const id of ids) await g.entities.retype(id.replace("person", old), type);
        expect(await groups(g)).toEqual([[[`${type}:jane-doe`, `${type}:jd`], "alias"]]);
      }
      await g.entities.unmerge(live.id);
      expect(await idsOf(g)).toContain(absorbed);
      expect(await groups(g)).toEqual([]);
    },
  );

  it.each(["bc", "cb"])("#2376 a split that its holder ended stays ended through retype: %s", async (order) => {
    const g = open({ resolver: "exact" });
    await g.insert.facts({ entities: people(["A", ["Nick"]], ["B", ["Nick"]], ["C", ["Nick"]]) });
    await split(g, "person:a", "person:b");
    await g.entities.merge("person:c", "person:a");
    expect(await groups(g)).toEqual([]);
    await g.entities.merge("person:b", "person:c");
    await g.entities.create("C", "Person", { id: "person:c", aliases: ["Nick"] });
    expect(await groups(g)).toEqual([[["person:b", "person:c"], "alias"]]);
    for (const name of order) await g.entities.retype(`person:${name}`, "Human");
    expect(await groups(g)).toEqual([[["human:b", "human:c"], "alias"]]);
  });

  it.each([JANE, JD])("#2376 a split survives retyping each side: %s first", async (eid) => {
    const g = await splitByAlias(open());
    for (const id of [eid, eid === JANE ? JD : JANE]) await g.entities.retype(id, "Human");
    expect(await groups(g)).toEqual([]);
  });

  it("#2376 a split survives erasing a source and a snapshot", async () => {
    const g = await splitByAlias(open());
    await g.insert.facts({ entities: [{ type: "Person", name: "JD" }] }, { source_id: "c" });
    await g.sources.erase("b");
    expect(await idsOf(g)).toEqual([JANE, JD]);
    expect(await groups(g)).toEqual([]);
    const copy = open();
    await copy.importSnapshot(await g.exportSnapshot({ allow_inconsistent: true }));
    expect(await groups(copy)).toEqual([]);
  });

  it("#2376 random splits never share a group and leave the rest as it was", async () => {
    let state = 2376;
    const rand = (n: number): number => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return Math.floor((state / 2147483648) * n);
    };
    for (let i = 0; i < 6; i++) {
      const g = open({ resolver: "exact" });
      const names = Array.from({ length: 14 }, (_, n) => `N${String(n).padStart(2, "0")}`);
      const nicks = ["Nick", "Dusty", "Ginger", "Shorty", "Red"];
      const rows = names.map((n) => [n, [...new Set(Array.from({ length: rand(3) }, () => nicks[rand(5)]!))]] as never);
      await g.insert.facts({ entities: people(...rows) });
      const before = await groups(g);
      const pairs = Array.from({ length: 1 + rand(5) }, () => {
        const a = rand(14);
        return [a, (a + 1 + rand(13)) % 14].map((n) => `person:${names[n]!.toLowerCase()}`) as [string, string];
      });
      for (const [a, b] of pairs) await split(g, a, b);
      const after = await groups(g);
      const torn = (ids: string[]): boolean => pairs.some((pair) => pair.every((id) => ids.includes(id)));
      const seen = after.flatMap(([ids]) => ids);
      expect(seen).toHaveLength(new Set(seen).size);
      expect(after.filter(([ids]) => torn(ids))).toEqual([]);
      for (const whole of before.filter(([ids]) => !torn(ids))) expect(after).toContainEqual(whole);
      for (const [ids] of after) expect(before.some(([old]) => ids.every((id) => old.includes(id)))).toBe(true);
    }
  });
}

await forEachStore("unmerged pairs", suite);

it("#2376 a long chain of merges is followed once", async () => {
  const size = 20_000;
  const at = "2026-01-01T00:00:00+00:00";
  const order = Array.from({ length: size }, (_, n) => n);
  const chain = order.map((n) => ({ id: `m${n}`, survivor_id: `e${n + 1}`, absorbed_id: `e${n}`, created_at: at }));
  const undone = chain.map((row, n) => ({ ...row, id: `u${n}`, survivor_id: "peer", reverted_at: at }));
  const runner = {
    async *iterNodes() {
      yield [...chain, ...undone];
    },
  } as unknown as GraphPrimitives;
  const began = performance.now();
  const splits = await scanSplits(runner, "ns", new Set(["peer", `e${size}`]));
  expect(performance.now() - began).toBeLessThan(5000);
  expect(splits).toEqual(order.map((n) => [`u${n}`, "peer", `e${size}`, null]));
});
