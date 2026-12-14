import { expect, it, vi } from "vitest";

import { ConflictError, preferenceId, type SelfGraph, ValidationError } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const codes = (pref: { warnings: { code: string }[] }) => pref.warnings.map((w) => w.code);

async function seed(g: SelfGraph): Promise<void> {
  await g.entities.create("Soham", "Person");
  await g.entities.create("HydraDB", "Company");
  await g.entities.create("Neo4j", "Company");
}

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "ps");

  it("supersedes a preference with its opposite stance and reasserts it when created again", async () => {
    const g = open();
    await seed(g);
    const liked = await g.preferences.create("person:soham", "database", "company:neo4j", {
      event_time: "2025-01-01",
    });
    const avoided = await g.preferences.create("person:soham", "database", "company:neo4j", { stance: "disinterest" });
    expect(codes(avoided)).toEqual(["preference_superseded"]);
    expect(avoided.warnings[0]!.message).toContain(liked.id);
    expect((await g.preferences.list("person:soham")).items.map((p) => p.id)).toEqual([avoided.id]);
    expect(await g.preferences.get(liked.id)).toBeNull();
    expect((await g.preferences.versions(liked.id))[0]!.invalidated_by).toBe(avoided.id);
    const now = (await g.retrieve("Soham")).context;
    expect(now).toContain("avoids Neo4j");
    expect(now).not.toContain("prefers Neo4j");
    expect((await g.retrieve("Soham", { as_of: "2025-06-01" })).context).toContain("prefers Neo4j");
    const update = g.preferences.update(liked.id, { strength: 0.5 });
    await expect(update).rejects.toBeInstanceOf(ValidationError);
    await expect(update).rejects.toMatchObject({ code: "preference_invalidated" });
    const again = await g.preferences.create("person:soham", "database", "company:neo4j");
    expect(again.revision).toBe(2);
    expect(codes(again)).toEqual(["preference_superseded"]);
    expect((await g.preferences.list("person:soham")).items.map((p) => p.id)).toEqual([liked.id]);
    await expect(g.preferences.create("person:soham", "database", "company:neo4j")).rejects.toBeInstanceOf(
      ConflictError,
    );
  });

  it("warns when a preference key gets a new value and keeps both current", async () => {
    const g = open();
    await seed(g);
    const first = await g.preferences.create("person:soham", "database", "company:neo4j");
    const second = await g.preferences.create("person:soham", "database", "company:hydradb");
    expect(codes(second)).toEqual(["preference_value_changed"]);
    expect(second.warnings[0]!.message).toContain(first.id);
    const ids = (await g.preferences.list("person:soham")).items.map((p) => p.id);
    expect(new Set(ids)).toEqual(new Set([first.id, second.id]));
    const other = await g.preferences.create("person:soham", "ide", "company:hydradb");
    const avoided = await g.preferences.create("person:soham", "database", "company:hydradb", {
      stance: "disinterest",
    });
    expect(other.warnings).toEqual([]);
    expect(codes(avoided)).toEqual(["preference_superseded"]);
  });

  it("supersedes an opposite stance on insert and warns once", async () => {
    const g = open();
    await seed(g);
    const pref = { subject_entity: "person:soham", key: "database", value_entity: "company:neo4j" };
    const liked = (await g.insert.facts({ preferences: [pref] })).preferences[0]!;
    const flipped = { preferences: [{ ...pref, stance: "disinterest" as const }] };
    const result = await g.insert.facts(flipped);
    expect(codes(result)).toEqual(["preference_superseded"]);
    expect((await g.preferences.list("person:soham")).items.map((p) => p.id)).toEqual([result.preferences[0]!.id]);
    expect(await g.preferences.get(liked.id)).toBeNull();
    expect((await g.insert.facts(flipped)).warnings).toEqual([]);
  });

  it("reasserts a superseded preference on a changed insert from now, not its old event time", async () => {
    const g = open();
    await seed(g);
    const pref = { subject_entity: "person:soham", key: "database", value_entity: "company:neo4j" };
    await g.insert.facts({ preferences: [{ ...pref, event_time: "2025-01-01" }] });
    await g.insert.facts({ preferences: [{ ...pref, stance: "disinterest" as const, event_time: "2025-06-01" }] });
    const again = await g.insert.facts({ preferences: [{ ...pref, strength: 0.9 }] });
    expect(codes(again)).toEqual(["preference_superseded"]);
    expect(again.preferences[0]!.is_current).toBe(true);
    const context = (await g.retrieve("Soham", { as_of: "2025-09-01" })).context;
    expect(context).toContain("avoids Neo4j");
    expect(context).not.toContain("prefers Neo4j");
  });

  it("writes no revisions or warnings on replayed preference inserts and keeps both stances on a merge", async () => {
    const g = open();
    await seed(g);
    const pref = { subject_entity: "person:soham", key: "database", value_entity: "company:neo4j" };
    const liked = { preferences: [{ ...pref, event_time: "2025-01-01" }] };
    const avoided = { preferences: [{ ...pref, stance: "disinterest" as const, event_time: "2025-06-01" }] };
    await g.insert.facts(liked);
    const newest = (await g.insert.facts(avoided)).preferences[0]!;
    for (let i = 0; i < 2; i++) {
      const stale = await g.insert.facts(liked);
      expect(stale.warnings).toEqual([]);
      expect(stale.preferences[0]!.is_current).toBe(false);
      expect((await g.insert.facts(avoided)).warnings).toEqual([]);
    }
    expect((await g.preferences.list("person:soham")).items.map((p) => p.id)).toEqual([newest.id]);
    const both = {
      preferences: [
        { ...pref, key: "ide" },
        { ...pref, key: "ide", stance: "disinterest" as const },
      ],
    };
    for (let i = 0; i < 3; i++) {
      const result = await g.insert.facts(both);
      expect(result.warnings).toEqual([]);
      expect(result.preferences.map((p) => [p.stance, p.revision, p.is_current])).toEqual([["disinterest", 1, true]]);
    }
    const aura = (await g.entities.create("Neo4j Aura", "Company")).id;
    const chosen = await g.preferences.create("person:soham", "editor", "company:neo4j");
    const refused = await g.preferences.create("person:soham", "editor", aura, { stance: "disinterest" });
    const merged = await g.entities.merge("company:neo4j", aura);
    expect(codes(merged)).toEqual(["entity_merged"]);
    const editor = async () => (await g.preferences.list("person:soham")).items.filter((p) => p.key === "editor");
    expect(new Set((await editor()).map((p) => p.stance))).toEqual(new Set(["preference", "disinterest"]));
    await g.entities.unmerge(merged.merges[0]!.id);
    expect(new Set((await editor()).map((p) => p.id))).toEqual(new Set([chosen.id, refused.id]));
  });

  it("writes an older opposite stance that arrives late as history and keeps the newer one current", async () => {
    const g = open();
    await seed(g);
    const pref = { subject_entity: "person:soham", key: "database", value_entity: "company:neo4j" };
    const avoided = await g.insert.facts({
      preferences: [{ ...pref, stance: "disinterest" as const, event_time: "2026-06-01" }],
    });
    const late = await g.insert.facts({ preferences: [{ ...pref, event_time: "2025-01-01" }] });
    const newest = avoided.preferences[0]!;
    const liked = late.preferences[0]!;
    expect(codes(late)).toEqual(["preference_superseded"]);
    expect(late.warnings[0]!.message.startsWith(`preference ${liked.id} was superseded by ${newest.id}`)).toBe(true);
    expect(liked.is_current).toBe(false);
    expect(liked.invalidated_by).toBe(newest.id);
    expect(liked.invalidated_at).toEqual(newest.event_time);
    expect((await g.preferences.list("person:soham")).items.map((p) => p.id)).toEqual([newest.id]);
    expect((await g.retrieve("Soham", { as_of: "2026-09-01" })).context).toContain("avoids Neo4j");
    const early = (await g.retrieve("Soham", { as_of: "2025-06-01" })).context;
    expect(early).toContain("prefers Neo4j");
    expect(early).not.toContain("avoids Neo4j");
    const created = await g.preferences.create("person:soham", "ide", "company:neo4j", { event_time: "2026-06-01" });
    const older = await g.preferences.create("person:soham", "ide", "company:neo4j", {
      stance: "disinterest",
      event_time: "2025-01-01",
    });
    expect(older.is_current).toBe(false);
    expect(older.invalidated_by).toBe(created.id);
    expect(codes(older)).toEqual(["preference_superseded"]);
  });

  it("treats preference keys that differ only in case as one key", async () => {
    const g = open();
    await seed(g);
    const liked = await g.preferences.create("person:soham", "Database", "company:neo4j");
    const avoided = await g.preferences.create("person:soham", "DATABASE", "company:neo4j", { stance: "disinterest" });
    expect([liked.key, avoided.key]).toEqual(["database", "database"]);
    expect(codes(avoided)).toEqual(["preference_superseded"]);
    for (const key of ["database", "Database", "DATABASE"]) {
      expect((await g.preferences.list("person:soham", { key })).items.map((p) => p.id)).toEqual([avoided.id]);
    }
    const flipped = { subject_entity: "person:soham", key: "dataBase", value_entity: "company:neo4j", strength: 0.9 };
    const result = await g.insert.facts({ preferences: [flipped] });
    expect(result.preferences[0]!.id).toBe(liked.id);
    expect(result.warnings.map((w) => w.code)).toEqual(["preference_superseded"]);
    expect(preferenceId("person:soham", "preference", "DATABASE", "company:neo4j")).toBe(liked.id);
  });

  it("correct moves a preference start and resettles the opposite stance", async () => {
    const g = open();
    await seed(g);
    const liked = await g.preferences.create("person:soham", "database", "company:neo4j", {
      event_time: "2020-01-01",
    });
    const avoided = await g.preferences.create("person:soham", "database", "company:neo4j", {
      stance: "disinterest",
      event_time: "2022-01-01",
    });
    const context = async (as_of: string) => (await g.retrieve("Soham", { as_of })).context;
    const fixed = await g.preferences.correct(avoided.id, { event_time: "2025-01-01" });
    expect([fixed.preference.is_current, fixed.changed, fixed.preference.corrections.length]).toEqual([
      true,
      [liked.id],
      1,
    ]);
    expect(await context("2023-06-01")).toContain("prefers Neo4j");
    expect(await context("2026-06-01")).toContain("avoids Neo4j");
    const early = await g.preferences.correct(avoided.id, { event_time: "2019-01-01" });
    expect([early.preference.is_current, early.changed]).toEqual([false, [liked.id, avoided.id].sort()]);
    expect((await g.preferences.get(liked.id))!.is_current).toBe(true);
    expect(await context("2021-06-01")).toContain("prefers Neo4j");
    await expect(g.preferences.correct(avoided.id, { event_time: "2018-01-01" })).rejects.toMatchObject({
      code: "preference_invalidated",
    });
  });

  it.runIf(!spec.transactional)(
    "correct again with the same time finishes a preference cut after retiring it before its rival",
    async () => {
      const g = open();
      await seed(g);
      const liked = await g.preferences.create("person:soham", "database", "company:neo4j", {
        event_time: "2020-01-01",
      });
      const avoided = await g.preferences.create("person:soham", "database", "company:neo4j", {
        stance: "disinterest",
        event_time: "2022-01-01",
      });
      const original = g.store.createEdges.bind(g.store);
      let calls = 0;
      const spy = vi.spyOn(g.store, "createEdges").mockImplementation(async (ns, from, to, rows) => {
        calls += 1;
        if (calls !== 2) return original(ns, from, to, rows);
        await original(
          ns,
          from,
          to,
          rows.filter((r) => r[3].is_current === false),
        );
        throw new Error("dropped");
      });
      await expect(g.preferences.correct(avoided.id, { event_time: "2019-01-01" })).rejects.toThrow("dropped");
      spy.mockRestore();
      expect([await g.preferences.get(liked.id), await g.preferences.get(avoided.id)]).toEqual([null, null]);
      const retry = await g.preferences.correct(avoided.id, { event_time: "2019-01-01" });
      expect([retry.preference.is_current, retry.changed]).toEqual([false, [liked.id, avoided.id].sort()]);
      expect((await g.preferences.get(liked.id))!.is_current).toBe(true);
      expect((await g.retrieve("Soham", { as_of: "2023-06-01" })).context).toContain("prefers Neo4j");
    },
  );

  it("correct sets a decision time and needs one", async () => {
    const g = open();
    await seed(g);
    const trace = await g.decisions.create("Pick a database", { event_time: "2022-01-01" });
    const fixed = await g.decisions.correct(trace.id, { event_time: "2021-01-01" });
    expect(fixed.event_time!.getUTCFullYear()).toBe(2021);
    await expect(g.decisions.correct(trace.id, { event_time: null as never })).rejects.toMatchObject({
      message: expect.stringContaining("needs event_time"),
      field: "event_time",
    });
  });

  it.each([1, 2])(
    "correct revision %i keeps the opposite stance retired from the preference start",
    async (revision) => {
      const g = open();
      await seed(g);
      const liked = await g.preferences.create("person:soham", "database", "company:neo4j", {
        event_time: "2020-01-01",
      });
      const avoided = await g.preferences.create("person:soham", "database", "company:neo4j", {
        stance: "disinterest",
        event_time: "2022-01-01",
      });
      await g.preferences.update(avoided.id, { properties: { why: "cost" }, event_time: "2023-01-01" });
      const moved = revision === 1 ? "2021-01-01" : "2024-01-01";
      const fixed = await g.preferences.correct(avoided.id, { event_time: moved, revision });
      expect(fixed.changed).toEqual(revision === 1 ? [liked.id] : []);
      const stances = async (year: number) => {
        const context = (await g.retrieve("Soham", { as_of: `${year}-06-01` })).context;
        return [context.includes("prefers Neo4j"), context.includes("avoids Neo4j")];
      };
      const start = revision === 1 ? 2021 : 2022;
      const seen = [];
      for (const year of [2020, start, 2023, 2025]) seen.push(await stances(year));
      expect(seen).toEqual([[true, false], ...Array(3).fill([false, true])]);
    },
  );
}

await forEachStore("preference stance", suite);
