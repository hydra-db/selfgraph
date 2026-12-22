import { expect, it, vi } from "vitest";
import { diffTimeline } from "../src/index.js";
import { CypherPrimitives } from "../src/stores/cypherPrimitives.js";
import { ANN_AT_ACME, forEachStore, freshGraphs, SINGLE_EMPLOYER, type StoreSpec } from "./helpers.js";

async function instant(): Promise<Date> {
  await new Promise((r) => setTimeout(r, 10));
  const stamp = new Date();
  await new Promise((r) => setTimeout(r, 10));
  return stamp;
}

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "diff");

  it("lists one entity's retirements and merges", async () => {
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    await g.insert.facts({ entities: [{ type: "Person", name: "Mergia Robert", aliases: ["Mergia Bob"] }] });
    const start = await instant();
    const acme = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    const globex = await g.relations.create("person:ann", "WORKS_AT", "company:globex");
    const merged = await g.insert.facts(
      { entities: [{ type: "Person", name: "Mergia Bob" }] },
      { resolver: "default" },
    );
    const record = merged.merges[0]!;
    await g.entities.unmerge(record.id);
    const end = await instant();
    const left = await g.diff(start, end, { entity: "company:acme" });
    expect(left.relations_added.map((r) => r.id)).toEqual([acme.id]);
    expect(left.relations_retired.map((r) => r.id)).toEqual([acme.id]);
    const joined = await g.diff(start, end, { entity: "company:globex" });
    expect([joined.relations_added.map((r) => r.id), joined.relations_retired]).toEqual([[globex.id], []]);
    const bob = await g.diff(start, end, { entity: "person:mergia-bob" });
    expect(bob.entities_merged.map((m) => m.id)).toEqual([record.id]);
    expect(bob.entities_unmerged.map((m) => m.id)).toEqual([record.id]);
    expect((await g.diff(start, end, { entity: "person:ann" })).entities_merged).toEqual([]);
  });

  it("lists preference, decision, merge, unmerge, and source history", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.create("Anvil", "Tool");
    await g.insert.facts({ entities: [{ type: "Person", name: "Mergia Robert", aliases: ["Mergia Bob"] }] });
    const start = await instant();
    const pref = await g.preferences.create("person:ann", "tool", "tool:anvil");
    await g.preferences.update(pref.id, { strength: 0.5 });
    const decision = await g.decisions.create("Pick a tool");
    const written = await instant();
    await g.decisions.update(decision.id, { summary: "the anvil" });
    const merged = await g.insert.facts(
      { entities: [{ type: "Person", name: "Mergia Bob" }] },
      { source_id: "doc", resolver: "default" },
    );
    const [record] = merged.merges;
    const middle = await instant();
    await g.entities.unmerge(record!.id);
    const end = await instant();
    const d = await g.diff(start, end);
    expect(d.preferences_added.map((p) => [p.id, p.revision])).toEqual([[pref.id, 1]]);
    expect(d.preferences_revised.map((p) => [p.id, p.revision, p.strength])).toEqual([[pref.id, 2, 0.5]]);
    expect(d.decisions_created.map((t) => t.id)).toEqual([decision.id]);
    expect(d.decisions_updated.map((t) => [t.id, t.summary])).toEqual([[decision.id, "the anvil"]]);
    expect(d.entities_merged.map((m) => [m.id, m.absorbed_id, m.survivor_id])).toEqual([
      [record!.id, record!.absorbed_id, record!.survivor_id],
    ]);
    expect(d.entities_unmerged.map((m) => [m.id, m.reverted_at !== null])).toEqual([[record!.id, true]]);
    expect(d.source_versions_added.map((v) => [v.source_id, v.id, v.media_type])).toEqual([
      ["doc", merged.source_version, "application/octet-stream"],
    ]);
    const early = await g.diff(start, written);
    expect(early.decisions_created.map((t) => t.id)).toEqual([decision.id]);
    expect([early.decisions_updated, early.entities_merged, early.source_versions_added]).toEqual([[], [], []]);
    const late = await g.diff(middle, end);
    expect([late.entities_merged, late.preferences_added, late.decisions_created]).toEqual([[], [], []]);
    expect(late.entities_unmerged.map((m) => m.id)).toEqual([record!.id]);
    const { since: _s, until: _u, limitations: _l, next_cursor: more, ...after } = await g.diff(end);
    expect(more).toBeNull();
    expect(Object.values(after).every((list) => list.length === 0)).toBe(true);
  });

  it("reports a certification once after a delete copies it to a new revision", async () => {
    const g = open({
      schema: {
        entities: [{ name: "Person" }, { name: "Company" }],
        relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }],
      },
      contradiction: "supersede",
    });
    for (const name of ["Acme", "Globex", "Initech"]) await g.entities.create(name, "Company");
    await g.entities.create("Ann", "Person");
    const start = await instant();
    const acme = await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: "2020-01-01" });
    await g.relations.certify(acme.id, { by: "alice" });
    const globex = await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: "2021-01-01" });
    await g.relations.uncertify(acme.id);
    await g.relations.create("person:ann", "WORKS_AT", "company:initech", { event_time: "2022-01-01" });
    const deleting = await instant();
    await g.relations.delete(globex.id);
    const end = await instant();
    const d = await g.diff(start, end);
    expect(d.relations_certified.map((r) => [r.id, r.revision])).toEqual([[acme.id, 1]]);
    expect(d.relations_uncertified.map((r) => [r.id, r.revision])).toEqual([[acme.id, 1]]);
    const later = await g.diff(deleting, end);
    expect([later.relations_certified, later.relations_uncertified]).toEqual([[], []]);
  });

  it.each([
    ["company:acme", "company:globex"],
    ["company:globex", "company:acme"],
  ])("orders writes within one clock tick by when they ran (%s then %s)", async (first, second) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
      await g.insert.facts({ entities: ANN_AT_ACME.entities });
      const { until } = await g.diff("1900-01-01");
      const older = await g.relations.create("person:ann", "WORKS_AT", first);
      const newer = await g.relations.create("person:ann", "WORKS_AT", second);
      expect((await g.relations.versions(older.id)).map((v) => [v.is_current, v.invalidated_by])).toEqual([
        [false, newer.id],
      ]);
      expect((await g.diff(until)).relations_added.map((r) => r.id).sort()).toEqual([older.id, newer.id].sort());
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports deleted, pruned, and deduped entities and relations", async () => {
    const g = open();
    for (const [name, type] of [
      ["Ann", "Person"],
      ["Bob", "Person"],
      ["Acme", "Company"],
      ["Old", "Temp"],
    ]) {
      await g.entities.create(name!, type!);
    }
    const works = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    const knows = await g.relations.create("person:ann", "KNOWS", "person:bob");
    const likes = await g.relations.create("person:bob", "LIKES", "company:acme");
    for (const id of ["relation:x1", "relation:x2"]) {
      await g.relations.create("person:bob", "KNOWS", "company:acme", { id });
    }
    const start = await instant();
    await g.relations.delete(knows.id);
    await g.entities.delete("person:ann");
    await g.maintenance.prune({ older_than: start, types: ["Temp"], dry_run: false });
    await g.maintenance.prune({ older_than: start, relation_types: ["LIKES"], dry_run: false });
    await g.maintenance.dedupeRelations({ dry_run: false });
    const end = await instant();
    const d = await g.diff(start, end);
    expect(d.entities_deleted.map((t) => [t.id, t.kind, t.type, t.cause])).toEqual([
      ["person:ann", "entity", "Person", "delete"],
      ["temp:old", "entity", "Temp", "prune"],
    ]);
    expect(
      Object.fromEntries(d.relations_deleted.map((t) => [t.id, [t.cause, t.from_entity, t.type, t.to_entity]])),
    ).toEqual({
      [knows.id]: ["delete", "person:ann", "KNOWS", "person:bob"],
      [works.id]: ["delete", "person:ann", "WORKS_AT", "company:acme"],
      [likes.id]: ["prune", "person:bob", "LIKES", "company:acme"],
      "relation:x2": ["dedupe", "person:bob", "KNOWS", "company:acme"],
    });
    expect(d.limitations).toEqual(["Entity edits are not visible.", "Event time corrections are not visible."]);
    const changes = diffTimeline(d).map((e) => e.change);
    expect([
      changes.filter((c) => c === "entity_deleted").length,
      changes.filter((c) => c === "relation_deleted").length,
    ]).toEqual([2, 4]);
    const bob = await g.diff(start, end, { entity: "person:bob" });
    expect(bob.entities_deleted).toEqual([]);
    expect(bob.relations_deleted.map((t) => t.id).sort()).toEqual([knows.id, likes.id, "relation:x2"].sort());
    const before = await g.diff(new Date(start.getTime() - 60_000), start);
    expect([before.entities_deleted, before.relations_deleted]).toEqual([[], []]);
  });
}
await forEachStore("graph diff", suite);

it("orders Bolt edge pages by relation id and revision", async () => {
  class Capture extends CypherPrimitives {
    query = "";
    protected async _run(query: string) {
      this.query = query;
      return { columns: [], rows: [], counters: {}, warnings: [] };
    }
  }
  const store = new Capture();
  await store.matchEdges("test", { from_label: "Entity", current_only: false, skip: 500, limit: 500 });
  expect(store.query).toContain("ORDER BY r.id, r.revision, from_e, to_e, t SKIP $skip LIMIT $limit");
});
