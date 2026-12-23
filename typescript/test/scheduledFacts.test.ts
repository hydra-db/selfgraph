import { afterEach, expect, it, vi } from "vitest";

import { SelfGraph } from "../src/index.js";
import { cypherWrites } from "../src/internal/cypherGuard.js";
import { now } from "../src/internal/time.js";
import * as ops from "../src/ops.js";
import { ANN_AT_ACME, forEachStore, freshGraphs, SINGLE_EMPLOYER, type StoreSpec, worksAt } from "./helpers.js";

const ahead = (): Date => new Date(now().getTime() + 30 * 86_400_000);

async function reads(g: SelfGraph, asOf?: Date): Promise<[string[], string[], string]> {
  const at = asOf === undefined ? {} : { as_of: asOf };
  const listed = (await g.relations.list({ from_entity: "person:ann" })).items.map((r) => r.to_entity);
  const near = (await g.neighbors("person:ann", at)).relations.map((r) => r.to_entity);
  const found = JSON.stringify((await g.retrieve("Ann Acme Globex Initech", at)).subgraph);
  return [listed, near, found];
}

async function scheduled(g: SelfGraph, at: Date): Promise<string> {
  await g.insert.facts(ANN_AT_ACME);
  const r = await g.insert.facts({ relations: [{ ...worksAt("person:ann", "company:globex"), event_time: at }] });
  return r.relations[0]!.id;
}

async function stances(g: SelfGraph, at: Date): Promise<[string, string]> {
  await g.entities.create("Ann", "Person");
  await g.entities.create("Tea", "Drink");
  const liked = await g.preferences.create("person:ann", "drink", "drink:tea");
  const avoid = await g.preferences.create("person:ann", "drink", "drink:tea", {
    stance: "disinterest",
    event_time: at,
  });
  return [liked.id, avoid.id];
}

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "schedfact");

  it("keeps a preference current until the opposite stance scheduled after it", async () => {
    const g = open();
    const [, avoid] = await stances(g, ahead());
    expect((await g.preferences.list("person:ann")).items.map((p) => p.stance)).toEqual(["preference"]);
    expect(await g.preferences.get(avoid)).toBeNull();
  });

  it("reads no scheduled versions on a repeated default read and returns copies of the kept ones", async () => {
    const g = open();
    await g.insert.facts(ANN_AT_ACME);
    for (const n of [5, 40]) {
      const ids = Array.from({ length: n }, (_, i) => `${n}x${i}`);
      await g.insert.facts({
        entities: ids.flatMap((i) => [
          { id: `law:l${i}`, type: "Law", name: `L${i}` },
          { id: `rate:r${i}`, type: "Rate", name: `R${i}` },
        ]),
        relations: ids.map((i) => ({
          type: "SETS",
          from_entity: `law:l${i}`,
          to_entity: `rate:r${i}`,
          event_time: ahead(),
        })),
      });
      expect((await g.relations.list({ from_entity: "person:ann" })).items.map((r) => r.to_entity)).toEqual([
        "company:acme",
      ]);
      const spy = vi.spyOn(g.store, "edgeVersions");
      const listed = await g.relations.list({ from_entity: "person:ann" });
      const read = spy.mock.calls.reduce((sum, call) => sum + (call[3] as string[]).length, 0);
      spy.mockRestore();
      expect([listed.items.map((r) => r.to_entity), read]).toEqual([["company:acme"], 0]);
    }
    const g2 = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    await scheduled(g2, ahead());
    const first = (await g2.relations.list({ from_entity: "person:ann" })).items[0]!;
    first.properties.note = "edited";
    first.to_entity = "company:edited";
    const again = (await g2.relations.list({ from_entity: "person:ann" })).items[0]!;
    expect([again.to_entity, again.properties.note]).toEqual(["company:acme", undefined]);
  });

  it.skipIf(spec.name === "sqlite")("drops the schedule another graph kept after a raw Cypher write", async () => {
    for (const query of [
      "CREATE (n)",
      "match (n) set n.a = 1",
      "MATCH (n)DETACH DELETE n",
      "MERGE (n) RETURN n",
      "MATCH (set) SET set.a = 1",
      "MATCH (n) WITH * CREATE (m)",
      "UNWIND [1] AS x CREATE(:T {id: x})",
      "MATCH (n) FOREACH (x IN [1] | SET n.a = x)",
      "MATCH (n) SET `n`.a = 1",
      "MATCH (create) DELETE create",
      "CALL { CREATE (n) } RETURN 1",
      "DROP TABLE T",
    ]) {
      expect([query, cypherWrites(query)]).toEqual([query, true]);
    }
    for (const query of [
      "MATCH (n:Set) RETURN n.delete, $create",
      "MATCH (n {set: 1}) RETURN 'DELETE' // DROP",
      "RETURN 1 AS `merge`",
      "MATCH (n) RETURN n.created",
      "MATCH (set) RETURN set",
      "MATCH (set) RETURN count(set) AS c",
      "MATCH (n) RETURN n.name AS create ORDER BY create LIMIT 5",
      "MATCH (n), (set) WHERE set IS NOT NULL AND n.a = set.a RETURN DISTINCT set ORDER BY n.a",
      "UNWIND [1] AS delete RETURN delete + 1 AS remove",
      "MATCH (a)-[set:R]->(b) WITH set MATCH (c) RETURN c",
    ]) {
      expect([query, cypherWrites(query)]).toEqual([query, false]);
    }
    const g1 = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    await scheduled(g1, ahead());
    const ns = g1.namespace;
    const g2 = new SelfGraph(g1.store, { namespace: ns });
    const listed = async (g: SelfGraph) =>
      (await g.relations.list({ from_entity: "person:ann" })).items.map((r) => r.to_entity);
    expect(await listed(g1)).toEqual(["company:acme"]);
    const rel = spec.name === "hydradb" ? "r:RELATES" : "r";
    const count = `MATCH (a)-[${rel}]->(b) WHERE r.ns = $ns RETURN count(*) AS n`;
    const drop = `MATCH (a)-[${rel}]->(b) WHERE r.ns = $ns DELETE r`;
    expect([cypherWrites(count), cypherWrites(drop)]).toEqual([false, true]);
    const token = await ops.writeGeneration(g1.store, ns);
    await g2.runCypher(count, { ns });
    expect(await ops.writeGeneration(g1.store, ns)).toBe(token);
    await g2.runCypher(drop, { ns });
    expect([await listed(g2), await listed(g1)]).toEqual([[], []]);
  });

  it("exports the stored timeline, so an insert schedules it again", async () => {
    const at = ahead();
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    const globex = await scheduled(g, at);
    const doc = await g.exportFacts();
    expect(doc.relations?.map((r) => r.to_entity)).toEqual(["company:globex"]);
    const h = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    await h.insert.facts(doc);
    expect(await h.relations.get(globex)).toBeNull();
    const near = await h.neighbors("person:ann", { as_of: new Date(at.getTime() + 2 * 3_600_000) });
    expect(near.relations.map((r) => r.to_entity)).toEqual(["company:globex"]);
  });

  it("pages a default list by id over current versions with the scheduled ones swapped in", async () => {
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    const globex = await scheduled(g, ahead());
    const people = Array.from({ length: 6 }, (_, i) => `P${i}`);
    await g.insert.facts({ entities: people.map((name) => ({ type: "Person", name })) });
    const facts = people.map((n) => worksAt(`person:${n.toLowerCase()}`, "company:acme", 2020));
    const rels = (await g.insert.facts({ relations: facts })).relations;
    await g.relations.update(rels[2]!.id, { event_time: ahead() });
    const want = await ops.relationsAsOf(g.store, g.namespace, { valid: now(), known: null }, {});
    const spy = vi.spyOn(g.store, "matchEdges");
    const got = [];
    let cursor: string | null = null;
    do {
      const page = await g.relations.list({ limit: 2, cursor });
      got.push(...page.items);
      cursor = page.next_cursor;
    } while (cursor !== null);
    expect(got.map((r) => [r.id, r.revision])).toEqual(want.map((r) => [r.id, r.revision]));
    expect(got.map((r) => r.id)).toContain(rels[2]!.id);
    expect(got.map((r) => r.id)).not.toContain(globex);
    expect(spy.mock.calls.length).toBeGreaterThan(0);
    expect(spy.mock.calls.every(([, options]) => options.current_only === true)).toBe(true);
  });

  it("prunes no entity a scheduled preference names", async () => {
    const g = open();
    await stances(g, ahead());
    await g.maintenance.prune({ older_than: now(), dry_run: false });
    expect(await g.entities.get("person:ann")).not.toBeNull();
    expect(await g.entities.get("drink:tea")).not.toBeNull();
    expect((await g.preferences.list("person:ann")).items.map((p) => p.stance)).toEqual(["preference"]);
  });

  it("prunes neither a scheduled relation nor the one it displaces", async () => {
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    const globex = await scheduled(g, ahead());
    const before = new Map<string, number>();
    for (const r of [...(await g.relations.list({ include_invalidated: true })).items, { id: globex }]) {
      before.set(r.id, (await g.relations.versions(r.id)).length);
    }
    const at = now();
    await g.maintenance.prune({ orphaned: true, older_than: at, retired_before: at, dry_run: false });
    await g.maintenance.prune({ older_than: at, dry_run: false });
    for (const [id, count] of before) expect((await g.relations.versions(id)).length).toBe(count);
    expect((await g.relations.list({ from_entity: "person:ann" })).items.map((r) => r.to_entity)).toEqual([
      "company:acme",
    ]);
  });
}

await forEachStore("scheduled facts", suite);

function timed(spec: StoreSpec) {
  const open = freshGraphs(spec, "schedfact");
  afterEach(() => vi.useRealTimers());

  it("reads by default as at now before and after a scheduled relation takes effect", async () => {
    const at = ahead();
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    const globex = await scheduled(g, at);
    const [listed, near, found] = await reads(g);
    expect(listed).toEqual(["company:acme"]);
    expect(near).toEqual(["company:acme"]);
    expect(found).toBe((await reads(g, now()))[2]);
    expect(await g.relations.get(globex)).toBeNull();
    await g.insert.facts({
      entities: [{ type: "Company", name: "Initech" }],
      relations: [worksAt("person:ann", "company:initech")],
    });
    const [after, nearAfter, foundAfter] = await reads(g);
    expect(after).toEqual(["company:initech"]);
    expect(nearAfter).toEqual(["company:initech"]);
    expect(foundAfter).toBe((await reads(g, now()))[2]);
    const later = new Date(at.getTime() + 2 * 3_600_000);
    vi.useFakeTimers({ toFake: ["Date"], now: later });
    const [scheduledList, scheduledNear, scheduledFound] = await reads(g);
    expect(scheduledList).toEqual(["company:globex"]);
    expect(scheduledNear).toEqual(["company:globex"]);
    expect(scheduledFound).toBe((await reads(g, later))[2]);
  });

  it("updates and certifies the version reads show and keeps its scheduled end", async () => {
    const at = ahead();
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    const globex = await scheduled(g, at);
    const acme = (await g.relations.list({ from_entity: "person:ann" })).items[0]!;
    const updated = await g.relations.update(acme.id, { set_properties: { role: "cto" } });
    expect([updated.is_current, updated.invalidated_by, updated.invalidated_at]).toEqual([false, globex, at]);
    await g.relations.certify(acme.id, { by: "reviewer" });
    const shown = (await g.relations.get(acme.id))!;
    expect([shown.properties, shown.certified_by]).toEqual([{ role: "cto" }, "reviewer"]);
    await g.relations.update(globex, { set_properties: { role: "ceo" } });
    expect(await g.relations.get(globex)).toBeNull();
    const p = open();
    const [liked] = await stances(p, at);
    await p.preferences.update(liked, { strength: 0.5 });
    const held = (await p.preferences.list("person:ann")).items.map((x) => [x.stance, x.strength]);
    expect(held).toEqual([["preference", 0.5]]);
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(at.getTime() + 2 * 3_600_000) });
    const listed = (await g.relations.list({ from_entity: "person:ann" })).items.map((r) => r.properties);
    expect(listed).toEqual([{ role: "ceo" }]);
    expect((await p.preferences.list("person:ann")).items.map((x) => x.stance)).toEqual(["disinterest"]);
  });

  it("writes to an id with a scheduled revision change the version reads show and the scheduled one", async () => {
    const at = ahead();
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    await g.insert.facts({
      ...ANN_AT_ACME,
      relations: [worksAt("person:ann", "company:acme", 2020, { title: "eng" })],
    });
    const later = { ...worksAt("person:ann", "company:acme", undefined, { title: "senior" }), event_time: at };
    const rid = (await g.insert.facts({ relations: [later] })).relations[0]!.id;
    const updated = await g.relations.update(rid, { set_properties: { team: "infra" } });
    const certified = await g.relations.certify(rid, { by: "reviewer" });
    const shown = (await g.relations.get(rid))!;
    for (const r of [updated, certified, shown]) expect(r.properties).toEqual({ title: "eng", team: "infra" });
    expect(shown.certified_by).toBe("reviewer");
    await g.entities.create("Tea", "Company");
    const pid = (await g.preferences.create("person:ann", "drink", "company:tea", { strength: 0.5 })).id;
    await g.preferences.update(pid, { strength: 0.7, event_time: at });
    await g.preferences.update(pid, { properties: { cup: "big" } });
    const liked = (await g.preferences.get(pid))!;
    expect([liked.strength, liked.properties]).toEqual([0.5, { cup: "big" }]);
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(at.getTime() + 2 * 3_600_000) });
    const after = (await g.relations.get(rid))!;
    expect([after.properties, after.certified_by]).toEqual([{ title: "senior", team: "infra" }, "reviewer"]);
    const kept = (await g.preferences.get(pid))!;
    expect([kept.strength, kept.properties]).toEqual([0.7, { cup: "big" }]);
  });

  it("merges keep the relation and preference a scheduled fact displaces until its time", async () => {
    const at = ahead();
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    await g.insert.facts({ ...ANN_AT_ACME, relations: [] });
    await g.entities.create("Annie", "Person");
    await g.insert.facts({ relations: [worksAt("person:annie", "company:acme", 2020)] });
    await g.insert.facts({ relations: [{ ...worksAt("person:annie", "company:globex"), event_time: at }] });
    await g.preferences.create("person:annie", "employer", "company:acme");
    await g.preferences.create("person:annie", "employer", "company:acme", { stance: "disinterest", event_time: at });
    await g.entities.merge("person:ann", "person:annie");
    const shown = async () => [
      (await g.relations.list({ from_entity: "person:ann" })).items.map((r) => r.to_entity),
      (await g.preferences.list("person:ann")).items.map((p) => p.stance),
    ];
    expect(await shown()).toEqual([["company:acme"], ["preference"]]);
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(at.getTime() + 2 * 3_600_000) });
    expect(await shown()).toEqual([["company:globex"], ["disinterest"]]);
  });

  it("takes facts scheduled on many days into effect on their day and clears passed months", async () => {
    const day = 86_400_000;
    const start = new Date((Math.floor(now().getTime() / day) + 1) * day + 12 * 3_600_000);
    const g = open();
    const things = Array.from({ length: 102 }, (_, i) => ({ type: "Thing", name: `T${i}`, id: `thing:t${i}` }));
    await g.insert.facts({ entities: things });
    const due = new Map<string, number>();
    for (let i = 0; i < 100; i++) {
      const at = new Date(start.getTime() + Math.floor(i / 2) * day);
      due.set((await g.relations.create("thing:t100", "DUE", `thing:t${i}`, { event_time: at })).id, Math.floor(i / 2));
    }
    const stored = async () => await g.store.matchNodes(g.namespace, "GraphSchedule", { limit: 500 });
    const index = (await stored()).find((n) => n.id === "GraphSchedule")!;
    expect([(await stored()).length > 2, Object.keys(index).length < 10]).toEqual([true, true]);
    for (const offset of [null, 0, 17, 49]) {
      if (offset !== null)
        vi.useFakeTimers({ toFake: ["Date"], now: new Date(start.getTime() + offset * day + 3_600_000) });
      const shown = (await g.relations.list({ from_entity: "thing:t100", limit: 200 })).items.map((r) => r.id).sort();
      const expected = [...due].filter(([, d]) => offset !== null && d <= offset).map(([rid]) => rid);
      expect(shown).toEqual(expected.sort());
    }
    const later = new Date(start.getTime() + 80 * day);
    vi.useFakeTimers({ toFake: ["Date"], now: later });
    await g.relations.create("thing:t100", "DUE", "thing:t101", { event_time: new Date(later.getTime() + day) });
    expect((await stored()).map((n) => n.id)).toEqual(["GraphSchedule"]);
  });
}

await forEachStore("scheduled facts over time", timed);
