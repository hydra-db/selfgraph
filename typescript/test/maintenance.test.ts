import { expect, it, vi } from "vitest";

import { type SelfGraph, ValidationError } from "../src/index.js";
import { relevanceScore } from "../src/maintenance.js";
import { NO_DELETES } from "../src/ops.js";
import {
  ANN_AT_ACME,
  captureLog,
  captureWarnings,
  forEachStore,
  freshGraphs,
  SINGLE_EMPLOYER,
  type StoreSpec,
  worksAt,
} from "./helpers.js";

const planner = vi.hoisted(() => ({ missesSteps: false }));

vi.mock("../src/maintenance.js", async (original) => {
  const actual = await original<typeof import("../src/maintenance.js")>();
  return {
    ...actual,
    steppedRelations: (...args: Parameters<typeof actual.steppedRelations>) =>
      planner.missesSteps ? Promise.resolve(new Set<string>()) : actual.steppedRelations(...args),
  };
});

const T0 = new Date("2026-01-01T00:00:00Z");
const days = (n: number, from = T0) => new Date(from.getTime() + n * 86_400_000);
const later = (n: number) => days(n, new Date());

async function cascading(g: SelfGraph): Promise<void> {
  await g.entities.create("Keep", "Person", { id: "person:keep" });
  for (const name of ["x", "y"]) await g.entities.create(name, "Temp", { id: `temp:${name}` });
  await g.relations.create("person:keep", "USES", "temp:x", { evidence: [{ source_id: "s", quote: "q" }] });
  const link = await g.relations.create("temp:x", "LINKS", "temp:y");
  await g.relations.update(link.id, { set_properties: { v: 2 } });
  await g.preferences.create("person:keep", "tool", "person:keep", { about_entity: "temp:x" });
  await g.preferences.create("temp:y", "tool", "person:keep");
  await g.decisions.create("Keep", {
    steps: [],
    id: "decision:keep",
    alternative_entities: ["temp:x", "temp:y", "person:keep"],
  });
  await g.decisions.create("Gone", { steps: [link.id], id: "decision:gone" });
}

async function cascadeState(g: SelfGraph): Promise<unknown[]> {
  const pref = (await g.preferences.list("person:keep")).items[0]!;
  return [
    (await g.entities.list()).items.map((e) => e.id),
    (await g.relations.list()).items.map((r) => [r.from_entity, r.type, r.to_entity]),
    (await g.decisions.list()).items.map((d) => d.id),
    (await g.decisions.get("decision:keep"))!.alternative_entities,
    [pref.about_entity, pref.revision],
  ];
}

async function prunable(g: SelfGraph) {
  await g.entities.create("Keep", "Person", { id: "person:keep" });
  await g.entities.create("Scratch", "Temp", { id: "temp:x" });
  await g.entities.create("Scratch2", "Temp", { id: "temp:y" });
  const rel = await g.relations.create("person:keep", "USES", "temp:x");
  const other = await g.relations.create("person:keep", "USES", "temp:y");
  await g.preferences.create("temp:x", "tool", "person:keep");
  const dec = await g.decisions.create("Pick", { steps: [rel.id], id: "decision:pick", actor_entity: "person:keep" });
  return { rel, other, dec };
}

const sorted = (ids: string[]) => [...ids].sort();

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "mt");

  it("scores in place, idempotently, and keeps relevance across updates", async () => {
    const g = open();
    await g.entities.create("A", "T", { id: "t:a", properties: { k: 1 } });
    await g.entities.create("B", "T", { id: "t:b" });
    await g.entities.create("C", "T", { id: "t:c" });
    const rel = await g.relations.create("t:a", "KNOWS", "t:b", { evidence: [{ source_id: "s1" }] });
    await g.relations.create("t:a", "LIKES", "t:c");
    const at = later(0);

    const dry = await g.maintenance.decay({ now: at, dry_run: true });
    expect([dry.updated_entities, dry.updated_relations]).toEqual([0, 0]);
    expect((await g.entities.get("t:a"))!.relevance).toBeNull();

    const before = (await g.entities.get("t:a"))!;
    const result = await g.maintenance.decay({ now: at, dry_run: false });
    expect(result.entities).toEqual(dry.entities);
    expect([result.updated_entities, result.updated_relations]).toEqual([3, 2]);
    const expected = relevanceScore([before.created_at, before.updated_at], at, 30, 2);
    expect(result.entities["t:a"]).toBe(expected);

    const a = (await g.entities.get("t:a"))!;
    expect(a.relevance).toBe(expected);
    expect(a.relevance_at!.getTime()).toBe(at.getTime());
    expect(a.updated_at.getTime()).toBe(before.updated_at.getTime());
    expect(a.properties).toEqual({ k: 1 });
    const stored = (await g.relations.get(rel.id))!;
    expect(stored.revision).toBe(1);
    expect(stored.relevance).toBe(relevanceScore([rel.created_at], at, 30, 1));
    expect(await g.relations.versions(rel.id)).toHaveLength(1);

    const again = await g.maintenance.decay({ now: at, dry_run: false });
    expect([again.updated_entities, again.updated_relations]).toEqual([0, 0]);

    await g.entities.update("t:a", { properties: { k: 2 } });
    expect((await g.entities.get("t:a"))!.relevance).toBe(expected);
    for (const bad of [0, -1, Number.POSITIVE_INFINITY, true, "30"]) {
      await expect(g.maintenance.decay({ half_life_days: bad as number })).rejects.toThrow(ValidationError);
    }
  });

  it("counts a self-relation once toward an entity's degree", async () => {
    const g = open();
    await g.entities.create("A", "T", { id: "t:a" });
    await g.entities.create("B", "T", { id: "t:b" });
    await g.relations.create("t:a", "KNOWS", "t:a");
    await g.relations.create("t:a", "KNOWS", "t:b");
    const at = later(0);
    const a = (await g.entities.get("t:a"))!;
    const result = await g.maintenance.decay({ now: at });
    expect(result.entities["t:a"]).toBe(relevanceScore([a.created_at, a.updated_at], at, 30, 2));
  });

  it("prunes by relevance and never matches unscored items", async () => {
    const g = open();
    const { other } = await prunable(g);
    expect((await g.maintenance.prune({ min_relevance: 1 })).entity_ids).toEqual([]);
    await g.maintenance.decay({ now: later(0), half_life_days: 1e-9, dry_run: false });
    await g.entities.create("Fresh", "Person", { id: "person:fresh" });
    const plan = await g.maintenance.prune({ min_relevance: 0.01, relation_types: ["USES"] });
    expect(plan.entity_ids).toEqual([]);
    expect(plan.relation_ids).toEqual([other.id]);
    const { result: done } = await captureWarnings(() => g.maintenance.prune({ min_relevance: 0.01, dry_run: false }));
    expect(done.entity_ids).not.toContain("person:fresh");
    expect(await g.entities.get("person:fresh")).not.toBeNull();
    expect(await g.entities.get("person:keep")).toBeNull();
  });

  it("keeps a duplicate's constructor property on dedupe instead of reporting a conflict", async () => {
    const g = open();
    await g.entities.create("A", "T", { id: "t:a" });
    await g.entities.create("B", "T", { id: "t:b" });
    await g.relations.create("t:a", "BUILT_BY", "t:b", { id: "relation:c1", properties: { year: 2024 } });
    await g.relations.create("t:a", "BUILT_BY", "t:b", { id: "relation:c2", properties: { constructor: "Ferrari" } });
    const done = await g.maintenance.dedupeRelations({ dry_run: false });
    expect(done.groups.map((p) => [p.survivor, p.conflicts])).toEqual([["relation:c1", {}]]);
    expect((await g.relations.get("relation:c1"))!.properties).toEqual({ year: 2024, constructor: "Ferrari" });
  });

  it("plans a prune, then applies it in batches with the same cascades as deleting one by one", async () => {
    const one = open();
    await cascading(one);
    await one.preferences.create("person:keep", "pick", "temp:y", { about_entity: "temp:x" });
    const counts = { ...NO_DELETES };
    for (const eid of ["temp:x", "temp:y"]) {
      const removed = await one.entities.delete(eid);
      expect(removed.warnings).toEqual([]);
      for (const key of Object.keys(counts) as Array<keyof typeof counts>) {
        if (key !== "warnings") counts[key] += removed[key];
      }
    }
    const batched = open();
    await cascading(batched);
    await batched.preferences.create("person:keep", "pick", "temp:y", { about_entity: "temp:x" });
    const cutoff = later(0.0005);
    const plan = await batched.maintenance.prune({ older_than: cutoff, types: ["Temp"] });
    expect([plan.dry_run, plan.entity_ids, plan.deleted]).toEqual([true, ["temp:x", "temp:y"], undefined]);
    expect(plan.relation_ids).toHaveLength(2);
    expect(await batched.entities.get("temp:x")).not.toBeNull();
    expect((await batched.maintenance.prune({ older_than: T0, types: ["Temp"] })).entity_ids).toEqual([]);
    const { result: done, logged } = await captureLog(() =>
      batched.maintenance.prune({ older_than: cutoff, types: ["Temp"], dry_run: false }),
    );
    expect(logged).toEqual([expect.stringMatching(/^info: pruned 2 entities and 2 relations/)]);
    expect(done.deleted).toEqual(counts);
    expect(counts).toEqual({
      warnings: [],
      deleted_entities: 2,
      deleted_relation_versions: 3,
      deleted_decisions: 1,
      deleted_preference_versions: 2,
      restored_relations: 0,
    });
    const state = await cascadeState(one);
    expect(await cascadeState(batched)).toEqual(state);
    expect(state).toEqual([["person:keep"], [], ["decision:keep"], ["person:keep"], [null, 2]]);
  });

  it("skips relations a contradiction invalidated", async () => {
    const g = open({ contradiction: "supersede", schema: SINGLE_EMPLOYER });
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    const ids: string[] = [];
    for (const [company, year] of [
      ["acme", 2020],
      ["globex", 2021],
    ] as const) {
      const res = await g.insert.facts({ relations: [worksAt("person:ann", `company:${company}`, year)] });
      ids.push(res.relations[0]!.id);
    }
    const [acme, globex] = ids;
    const decay = await g.maintenance.decay({ now: later(0), dry_run: false });
    expect(Object.keys(decay.relations)).toEqual([globex]);
    expect(decay.updated_relations).toBe(1);
    expect((await g.maintenance.dedupeRelations()).groups).toEqual([]);
    const plan = await g.maintenance.prune({ older_than: later(0.0005), relation_types: ["WORKS_AT"] });
    expect(plan.relation_ids).toEqual([globex]);
    await g.maintenance.prune({ older_than: later(0.0005), relation_types: ["WORKS_AT"], dry_run: false });
    expect((await g.relations.list({ include_invalidated: true })).items.map((r) => r.id)).toEqual([acme]);
  });

  it("compacts history retired before a time and prunes orphaned entities", async () => {
    const g = open({ contradiction: "supersede", schema: SINGLE_EMPLOYER });
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    const ids: string[] = [];
    for (const [company, year] of [
      ["acme", 2020],
      ["globex", 2021],
    ] as const) {
      const res = await g.insert.facts({ relations: [worksAt("person:ann", `company:${company}`, year)] });
      ids.push(res.relations[0]!.id);
    }
    const [acme, globex] = ids as [string, string];
    for (const v of [1, 2]) await g.relations.update(globex, { set_properties: { v } });
    await g.entities.create("Lonely", "Person");
    await g.entities.create("Liked", "Company");
    await g.preferences.create("person:ann", "tool", "company:liked");
    const cutoff = later(0.0005);
    const plan = await g.maintenance.prune({ retired_before: cutoff });
    expect([plan.entity_ids, plan.relation_ids, plan.retired_versions]).toEqual([[], [acme], { [globex]: 2 }]);
    expect((await g.maintenance.prune({ retired_before: T0 })).retired_versions).toEqual({});
    expect((await g.maintenance.prune({ retired_before: cutoff, relation_types: ["KNOWS"] })).relation_ids).toEqual([]);
    const orphans = await g.maintenance.prune({ orphaned: true });
    expect([orphans.entity_ids, orphans.relation_ids]).toEqual([["company:acme", "person:lonely"], [acme]]);
    expect((await g.maintenance.prune({ orphaned: true, older_than: T0 })).entity_ids).toEqual([]);
    const done = await g.maintenance.prune({ retired_before: cutoff, dry_run: false });
    expect([done.relation_ids, done.retired_versions, done.deleted!.deleted_relation_versions]).toEqual([
      [acme],
      { [globex]: 2 },
      3,
    ]);
    expect((await g.relations.list({ include_invalidated: true })).items.map((r) => r.id)).toEqual([globex]);
    expect((await g.relations.versions(globex)).map((v) => [v.revision, v.properties])).toEqual([[3, { v: 2 }]]);
    const pruned = await g.maintenance.prune({ orphaned: true, dry_run: false });
    expect(pruned.entity_ids).toEqual(["company:acme", "person:lonely"]);
    expect(await g.entities.get("company:liked")).not.toBeNull();
    await expect(g.maintenance.prune({ types: ["Person"] })).rejects.toThrow(
      "prune needs min_relevance, older_than, orphaned, or retired_before",
    );
  });

  it("keeps a retired relation a decision uses as a step in a history prune", async () => {
    const g = open({ contradiction: "supersede", schema: SINGLE_EMPLOYER });
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    const ids: string[] = [];
    for (const [company, year] of [
      ["acme", 2020],
      ["globex", 2021],
    ] as const) {
      const res = await g.insert.facts({ relations: [worksAt("person:ann", `company:${company}`, year)] });
      ids.push(res.relations[0]!.id);
    }
    const [acme, globex] = ids as [string, string];
    const dec = await g.decisions.create("Move to Globex", { steps: [acme, globex], actor_entity: "person:ann" });
    const cutoff = later(0.0005);
    const plan = await g.maintenance.prune({ retired_before: cutoff, orphaned: true });
    const done = await g.maintenance.prune({ retired_before: cutoff, orphaned: true, max_delete: 0, dry_run: false });
    for (const result of [plan, done]) {
      expect([result.entity_ids, result.relation_ids, result.retired_versions]).toEqual([[], [], {}]);
      expect(result.decision_steps).toEqual([acme]);
    }
    expect(done.deleted!.deleted_decisions).toBe(0);
    expect((await g.decisions.get(dec.id))!.steps.map((s) => s.relation_id)).toEqual([acme, globex]);
    expect((await g.relations.versions(acme)).map((v) => v.is_current)).toEqual([false]);
    await g.decisions.delete(dec.id);
    const after = await g.maintenance.prune({ retired_before: cutoff, orphaned: true, dry_run: false });
    expect([after.entity_ids, after.relation_ids, after.decision_steps]).toEqual([["company:acme"], [acme], []]);
  });

  const withStepsUnseenByThePlan = async <T>(prune: () => Promise<T>): Promise<T> => {
    planner.missesSteps = true;
    try {
      return await prune();
    } finally {
      planner.missesSteps = false;
    }
  };

  it("keeps a relation a decision took as a step since the scan in an applied prune", async () => {
    const g = open({ schema: SINGLE_EMPLOYER });
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    const job = (await g.relations.create("person:ann", "WORKS_AT", "company:acme")).id;
    await g.decisions.create("Hire Ann", { steps: [job], actor_entity: "person:ann" });
    const done = await withStepsUnseenByThePlan(() =>
      g.maintenance.prune({ older_than: later(0.0005), relation_types: ["WORKS_AT"], dry_run: false }),
    );
    expect([done.relation_ids, done.decision_steps, done.deleted!.deleted_decisions]).toEqual([[], [job], 0]);
    expect(await g.relations.get(job)).not.toBeNull();
  });

  it("repoints every step on dedupeRelations and never deletes a decision", async () => {
    const g = open();
    for (const n of ["a", "b", "c"]) await g.entities.create(n.toUpperCase(), "T", { id: `t:${n}` });
    for (const id of ["relation:x1", "relation:x2", "relation:x3"])
      await g.relations.create("t:a", "KNOWS", "t:b", { id });
    for (const id of ["relation:y1", "relation:y2"]) await g.relations.create("t:b", "KNOWS", "t:c", { id });
    await g.relations.update("relation:x3", { set_properties: { v: 2 } });
    await g.relations.update("relation:x3", { set_properties: { v: 3 } });
    const steps: Record<string, string[]> = {
      "decision:both": ["relation:x1", "relation:x2"],
      "decision:versions": ["relation:x3"],
      "decision:groups": ["relation:x3", "relation:y2", "relation:x2"],
    };
    for (const [id, rels] of Object.entries(steps)) await g.decisions.create(id, { steps: rels, id });
    const done = await g.maintenance.dedupeRelations({ dry_run: false });
    expect([done.deleted?.deleted_decisions, done.deleted?.deleted_relation_versions]).toEqual([0, 5]);
    const got: Record<string, string[]> = {};
    for (const id of Object.keys(steps)) got[id] = (await g.decisions.get(id))!.steps.map((s) => s.relation_id);
    expect(got).toEqual({
      "decision:both": ["relation:x1", "relation:x1"],
      "decision:versions": ["relation:x1"],
      "decision:groups": ["relation:x1", "relation:y1", "relation:x1"],
    });
    const h = open({ contradiction: "supersede", schema: SINGLE_EMPLOYER });
    await h.insert.facts({ entities: ANN_AT_ACME.entities });
    const old = await h.relations.create("person:ann", "WORKS_AT", "company:acme");
    await h.relations.create("person:ann", "WORKS_AT", "company:globex", { id: "relation:g1" });
    await h.relations.create("person:ann", "WORKS_AT", "company:globex", { id: "relation:g2", contradiction: "off" });
    await h.decisions.create("Move", { steps: [old.id, "relation:g2"], id: "decision:move" });
    const merged = await h.maintenance.dedupeRelations({ dry_run: false });
    expect(merged.groups.map((p) => [p.survivor, p.duplicates])).toEqual([["relation:g1", ["relation:g2"]]]);
    expect(merged.deleted?.deleted_decisions).toBe(0);
    expect((await h.decisions.get("decision:move"))!.steps.map((s) => s.relation_id)).toEqual([old.id, "relation:g1"]);
  });

  it("keeps the endpoints of a relation newer than older_than", async () => {
    const g = open();
    const pause = () => new Promise((resolve) => setTimeout(resolve, 10));
    for (const name of ["a", "b", "c"]) await g.entities.create(name, "T", { id: `t:${name}` });
    await pause();
    const cutoff = new Date();
    await pause();
    const fresh = (await g.relations.create("t:a", "KNOWS", "t:b")).id;
    const plan = await g.maintenance.prune({ older_than: cutoff });
    expect([plan.entity_ids, plan.relation_ids]).toEqual([["t:c"], []]);
    const done = await g.maintenance.prune({ older_than: cutoff, dry_run: false });
    expect([done.entity_ids, done.relation_ids]).toEqual([["t:c"], []]);
    expect(await g.relations.get(fresh)).not.toBeNull();
    expect(sorted((await g.entities.list()).items.map((e) => e.id))).toEqual(["t:a", "t:b"]);
  });

  it("keeps what was written since decay out of a min_relevance prune", async () => {
    const g = open();
    for (const name of ["a", "b", "c", "d"]) await g.entities.create(name.toUpperCase(), "T", { id: `t:${name}` });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await g.maintenance.decay({ now: later(0), half_life_days: 1e-9, dry_run: false });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await g.insert.facts({ entities: [{ name: "A", type: "T" }] }, { source_id: "again" });
    const fresh = (await g.relations.create("t:b", "KNOWS", "t:c")).id;
    expect((await g.entities.get("t:a"))!.relevance).not.toBeNull();
    const plan = await g.maintenance.prune({ min_relevance: 0.5 });
    expect([plan.entity_ids, plan.relation_ids]).toEqual([["t:d"], []]);
    const done = await g.maintenance.prune({ min_relevance: 0.5, dry_run: false });
    expect([done.entity_ids, done.relation_ids]).toEqual([["t:d"], []]);
    expect(await g.relations.get(fresh)).not.toBeNull();
    expect(sorted((await g.entities.list()).items.map((e) => e.id))).toEqual(["t:a", "t:b", "t:c"]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await g.maintenance.decay({ now: later(0), half_life_days: 1e-9, dry_run: false });
    const again = await g.maintenance.prune({ min_relevance: 0.5 });
    expect([again.entity_ids, again.relation_ids]).toEqual([["t:a", "t:b", "t:c"], [fresh]]);
  });
}

await forEachStore("maintenance", suite);
