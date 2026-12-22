import { expect, it } from "vitest";

import type { SelfGraph } from "../src/index.js";
import { L_WRITE_GENERATION } from "../src/labels.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const [ACME, WIDGETS, ADA, GLOBEX] = ["company:acme", "company:acme-widgets", "person:ada", "company:globex"];
const WRITES = [
  "createEdge",
  "createEdges",
  "deleteEdges",
  "deleteEdgesTouchingByType",
  "deleteNode",
  "deleteNodes",
  "deleteNodesBy",
  "updateCurrentEdge",
  "upsertNode",
  "upsertNodes",
  "removeNodeLabel",
];

const sorted = <T>(items: T[]): T[] => items.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));

/**
 * Read what a move changes, without timestamps: relations and whether each reads back by id, entities, merges, preferences, decisions with their step ends, and the statements behind each evidence record.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<unknown>): the snapshot.
 */
async function state(g: SelfGraph): Promise<unknown> {
  const relations: unknown[] = [];
  for (const r of (await g.relations.list({ include_invalidated: true, limit: 1000 })).items) {
    const found = await g.relations.get(r.id);
    const evidence = sorted((await g.relations.evidence(r.id)).items.map((e) => [e.source_id, e.quote]));
    relations.push([r.id, r.from_entity, r.type, r.to_entity, r.revision, r.is_current, r.properties, evidence]);
    relations.push([r.id, found === null ? null : [found.from_entity, found.to_entity, found.revision]]);
  }
  const entities = (await g.entities.list({ limit: 1000 })).items.map((e) => [e.id, e.type, [...e.aliases].sort()]);
  const merges: unknown[] = [];
  for (const [id] of sorted(entities)) {
    for (const m of (await g.entities.merges(id as string)).items) {
      merges.push([m.id, m.rewrites.map((rw) => [rw.kind, rw.id, rw.existed, rw.dropped])]);
    }
  }
  const prefs = (await g.preferences.list({ limit: 1000 })).items.map((p) => [p.id, p.subject_entity, p.value_entity]);
  const decisions = (await g.decisions.list({ limit: 1000 })).items.map((d) => [
    d.id,
    d.actor_entity,
    d.outcome_entity,
    d.steps.map((s) => [s.relation_id, s.from_entity, s.to_entity]),
  ]);
  const evidence = await g.store.matchNodes(g.namespace, "Evidence", { limit: 1000 });
  const via = evidence.map((e) => [e.target_id, e.source_id, e.via ?? null]);
  return [sorted(relations), sorted(entities), merges, sorted(prefs), sorted(decisions), sorted(via)];
}

/**
 * Make the store fail its k-th write, counting every write.
 *
 * @param g (SelfGraph): the graph.
 * @param k (number): the write to fail, or 0 for none.
 * @return ({ count: number; restore: () => void }): the write count so far, and a way to put the store back.
 */
function cutAt(g: SelfGraph, k: number): { count: number; restore: () => void } {
  const store = g.store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const seen = { count: 0, restore: () => {} };
  const real = WRITES.map((name) => [name, store[name]!] as const);
  for (const [name, write] of real) {
    store[name] = async (...args: unknown[]) => {
      if (args[1] === L_WRITE_GENERATION) return write.apply(g.store, args);
      seen.count += 1;
      if (seen.count === k) throw new Error("connection lost");
      return write.apply(g.store, args);
    };
  }
  seen.restore = () => {
    for (const [name, write] of real) store[name] = write;
  };
  return seen;
}

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "moves");

  it.each([
    [GLOBEX, false],
    [ACME, false],
    [GLOBEX, true],
    [ACME, true],
  ])(
    "keeps a retired relation through a merge and an unmerge cut at any write (%s, stated again since: %s)",
    async (to, again) => {
      const build = async (): Promise<SelfGraph> => {
        const g = open();
        const entities = ["Acme", "Acme Widgets", "Globex"].map((name) => ({ type: "Company", name }));
        await g.insert.facts({ entities: [...entities, { type: "Person", name: "Ada" }] });
        const knows = { from_entity: ADA, type: "KNOWS", to_entity: WIDGETS };
        await g.insert.facts({ relations: [knows] }, { source_id: "s1" });
        await g.sources.retire("s1");
        await g.insert.facts({ relations: [{ ...knows, to_entity: to }] }, { source_id: "s2" });
        return g;
      };
      const merge = async (g: SelfGraph) => (await g.entities.merge(ACME, WIDGETS)).merges[0]!.id;
      const restate = async (g: SelfGraph): Promise<void> => {
        if (!again) return;
        const old = (await g.relations.list({ from_entity: ADA, include_invalidated: true })).items.find(
          (r) => !r.is_current,
        )!;
        const fact = { id: old.id, from_entity: ADA, type: "KNOWS", to_entity: old.to_entity };
        await g.insert.facts({ relations: [fact] }, { source_id: "s3" });
      };
      const relations = async (g: SelfGraph) => ((await state(g)) as unknown[])[0];
      const g = await build();
      const before = await relations(g);
      const merging = cutAt(g, 0);
      const id = await merge(g);
      merging.restore();
      const merged = await state(g);
      await restate(g);
      const undoing = cutAt(g, 0);
      await g.entities.unmerge(id);
      undoing.restore();
      const whole = await relations(g);
      if (again) expect(whole).not.toEqual(before);
      else expect(whole).toEqual(before);
      for (let k = 1; k <= merging.count; k++) {
        const cut = await build();
        const counted = cutAt(cut, k);
        await expect(merge(cut)).rejects.toThrow("connection lost");
        counted.restore();
        if ((await cut.entities.get(WIDGETS)) !== null) await merge(cut);
        expect([k, await state(cut)]).toEqual([k, merged]);
      }
      for (let k = 1; k <= undoing.count; k++) {
        const cut = await build();
        const mid = await merge(cut);
        await restate(cut);
        const counted = cutAt(cut, k);
        await expect(cut.entities.unmerge(mid)).rejects.toThrow("connection lost");
        counted.restore();
        await cut.entities.unmerge(mid).catch((e: unknown) => expect(e).toMatchObject({ code: "merge_reverted" }));
        expect([k, await relations(cut)]).toEqual([k, whole]);
      }
    },
    600_000,
  );
}

await forEachStore("interrupted moves", suite);
