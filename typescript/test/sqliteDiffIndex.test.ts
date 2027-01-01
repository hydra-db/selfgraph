import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SelfGraph, SQLiteStore } from "../src/index.js";
import type { Props } from "../src/protocols.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");

describe.skipIf(!sqlite)("the SQLite diff index", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "diff-index-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const open = (options = {}): [SelfGraph, SQLiteStore] => {
    const store = new SQLiteStore(join(dir, "g.sqlite"), options);
    return [new SelfGraph(store, { extraction: "off" }), store];
  };
  const inFile = (run: (db: InstanceType<NonNullable<typeof sqlite>["DatabaseSync"]>) => unknown): unknown => {
    const db = new sqlite!.DatabaseSync(join(dir, "g.sqlite"));
    try {
      return run(db);
    } finally {
      db.close();
    }
  };
  const indexes = (): Map<string, string> =>
    inFile(
      (db) =>
        new Map(
          db
            .prepare("SELECT name, sql FROM sqlite_master WHERE name GLOB '*_changed_v*' ORDER BY name DESC")
            .all()
            .map((row) => [row.name as string, row.sql as string]),
        ),
    ) as Map<string, string>;
  const facts = (a: string, b: string, more = {}) => ({
    entities: [a, b].map((name) => ({ type: "Person", name })),
    relations: [{ from_entity: `person:${a}`, type: "KNOWS", to_entity: `person:${b}` }],
    ...more,
  });
  const load = (g: SelfGraph) =>
    g.insert.facts(
      {
        entities: Array.from({ length: 120 }, (_, i) => ({ type: "Person", name: `old${i}` })),
        relations: Array.from({ length: 60 }, (_, i) => ({
          from_entity: `person:old${2 * i}`,
          type: "KNOWS",
          to_entity: `person:old${2 * i + 1}`,
        })),
      },
      { source_id: "old" },
    );
  const tick = async (times: Date[]): Promise<void> => {
    await new Promise((done) => setTimeout(done, 2));
    times.push(new Date());
  };

  it.each(["", " WITHOUT ROWID"])("answers from what changed as a full read does%s", async (nodes) => {
    inFile((db) => db.exec(`CREATE TABLE nodes(ns, id, label, doc, PRIMARY KEY(ns, id))${nodes}`));
    const [g, store] = open();
    await load(g);
    expect(indexes().size).toBe(0);
    const times = [new Date()];
    await g.diff(times[0]!);
    expect([...indexes().keys()]).toEqual(["nodes_changed_v1", "edges_changed_v1"]);
    for (const [a, b] of [
      ["ann", "bob"],
      ["cy", "dee"],
      ["eve", "fay"],
      ["ida", "jo"],
    ]) {
      await tick(times);
      await g.insert.facts(facts(a!, b!), { source_id: `s${a}` });
    }
    const likes = { subject_entity: "person:ann", key: "likes", value_entity: "person:cy" };
    const decisions = [{ title: "Go", actor_entity: "person:ann" }];
    await g.insert.facts(facts("ann", "cy", { preferences: [likes], decisions }), { source_id: "more" });
    const rids = new Map((await g.relations.list({ limit: 500 })).items.map((r) => [r.to_entity, r.id]));
    const changes: Array<() => Promise<unknown>> = [
      () => g.entities.update("person:bob", { properties: { age: 4 } }),
      () => g.relations.update(rids.get("person:dee")!, { set_properties: { since: 2020 } }),
      () => g.relations.certify(rids.get("person:fay")!, { by: "ann" }),
      () => g.relations.end(rids.get("person:cy")!, { at: new Date(Date.now() + 9e8) }),
      () => g.entities.merge("person:ida", "person:jo"),
      () => g.relations.uncertify(rids.get("person:fay")!),
      async () => g.entities.unmerge((await g.entities.merges("person:ida")).items[0]!.id),
      () => g.sources.erase("seve"),
      () => g.entities.delete("person:dee"),
    ];
    for (const change of changes) {
      await tick(times);
      await change();
    }
    await tick(times);
    const until = new Date();
    let scans = 0;
    const match = store.matchNodes.bind(store);
    store.matchNodes = (...args: Parameters<typeof match>) => {
      if (!args[2]?.any_of) scans += 1;
      return match(...args);
    };
    const answers = async (graph: SelfGraph): Promise<unknown[]> => {
      const found: unknown[] = [];
      for (const since of times) {
        for (const options of [{}, { entity: "person:ann" }, { limit: 3 }]) {
          found.push(await graph.diff(since, until, options));
        }
      }
      return found;
    };
    const indexed = await answers(g);
    expect(scans).toBe(0);
    Object.defineProperty(store, "changedSince", { value: undefined, configurable: true });
    expect(indexed).toEqual(await answers(g));
    expect(scans).toBeGreaterThan(0);
    await g.close();
    const [reader] = open({ read_only: true });
    expect(await answers(reader)).toEqual(indexed);
    await reader.close();
  });

  it.each([
    ["Z", "2100-01-01T00:00:30.500000Z"],
    ["no fraction", "2100-01-01T00:00:30+00:00"],
    ["an offset", "2099-12-31T19:00:30.500000-05:00"],
  ])("finds rows whose times another program wrote with %s", async (_, stamp) => {
    const [g, store] = open();
    await load(g);
    await g.diff(new Date());
    expect(indexes().size).toBe(2);
    inFile((db) => {
      db.prepare(
        "UPDATE nodes SET doc = json_set(doc, '$.created_at', ?) WHERE id IN ('person:old0', 'person:old1')",
      ).run(stamp);
      db.prepare("UPDATE edges SET doc = json_set(doc, '$.created_at', ?) WHERE from_id = 'person:old0'").run(stamp);
    });
    const window = ["2100-01-01T00:00:00Z", "2100-01-01T00:01:00Z"] as const;
    const found = await g.diff(...window);
    expect([found.entities_created.length, found.relations_added.length]).toEqual([2, 1]);
    Object.defineProperty(store, "changedSince", { value: undefined });
    expect(await g.diff(...window)).toEqual(found);
    await g.close();
  });

  it("neither waits nor fails when the index cannot be built, nor lets a broken row stop a write", async () => {
    const [g, store] = open();
    await g.insert.facts(facts("ann", "bob"), { source_id: "old" });
    const window = ["2020-01-01", "2100-01-01"] as const;
    const writer = new sqlite!.DatabaseSync(join(dir, "g.sqlite"));
    writer.exec("BEGIN IMMEDIATE");
    const start = Date.now();
    const found = await g.diff(...window);
    expect(Date.now() - start).toBeLessThan(2000);
    expect(found.entities_created).toHaveLength(2);
    writer.exec("ROLLBACK");
    writer.close();
    expect(indexes().size).toBe(0);
    const [reader] = open({ read_only: true });
    expect(await reader.diff(...window)).toEqual(found);
    await reader.close();
    expect(indexes().size).toBe(0);
    expect(await g.diff(...window)).toEqual(found);
    expect(indexes().size).toBe(2);
    const answer = (): Promise<unknown> => g.diff("2099-01-01", "2100-01-01").catch((exc) => String(exc));
    const doc = inFile((db) => db.prepare("SELECT doc FROM edges WHERE etype = 'KNOWS'").get()!.doc) as string;
    const broken = ["[]", '{"id": 1', JSON.stringify({ ...(JSON.parse(doc) as Props), created_at: "yesterday" })];
    for (const text of broken) {
      inFile((db) => db.prepare("UPDATE edges SET doc = ? WHERE etype = 'KNOWS'").run(text));
      const indexed = await answer();
      expect(indexed).toBeTypeOf("string");
      Object.defineProperty(store, "changedSince", { value: undefined, configurable: true });
      expect(await answer()).toBe(indexed);
      Reflect.deleteProperty(store, "changedSince");
    }
    await g.close();
  });

  it("is the same in both SDKs", async () => {
    const [g] = open();
    await g.diff("2020-01-01");
    await g.close();
    expect([...indexes().values()].map((sql) => createHash("sha256").update(sql).digest("hex").slice(0, 16))).toEqual([
      "a9f4edb0f4eec4b8",
      "f68b920e7ff7bd07",
    ]);
  });
});
