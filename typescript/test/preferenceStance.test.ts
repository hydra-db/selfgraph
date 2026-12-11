import { expect, it } from "vitest";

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
}

await forEachStore("preference stance", suite);
