import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SelfGraph, SQLiteStore } from "../src/index.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");
const FIELDS = [
  ["merge_to", "Entity"],
  ["retype_to", "Entity"],
  ["ref", "Evidence"],
  ["sync_folder", "Source"],
  ["actor_entity", "DecisionTrace"],
  ["outcome_entity", "DecisionTrace"],
  ["from_entity", "DecisionStep"],
  ["to_entity", "DecisionStep"],
  ["subject_entity", "Profile"],
  ["about_entity", "Profile"],
] as const;
const NAMES = FIELDS.map(([key, label]) => `${label === "Profile" ? "edges" : "nodes"}_${key}`);

describe.skipIf(!sqlite)("the SQLite indexes of rare fields", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rare-index-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const open = (options = {}): [SelfGraph, SQLiteStore] => {
    const store = new SQLiteStore(join(dir, "g.sqlite"), options);
    return [new SelfGraph(store, { extraction: "off" }), store];
  };
  const inFile = <T>(run: (db: InstanceType<NonNullable<typeof sqlite>["DatabaseSync"]>) => T): T => {
    const db = new sqlite!.DatabaseSync(join(dir, "g.sqlite"));
    try {
      return run(db);
    } finally {
      db.close();
    }
  };
  const indexes = (): Map<string, string> =>
    inFile((db) => {
      const rows = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index'").all();
      const held = new Map(rows.map((row) => [row.name as string, row.sql as string]));
      return new Map(NAMES.filter((name) => held.has(name)).map((name) => [name, held.get(name)!]));
    });
  const load = async (g: SelfGraph): Promise<void> => {
    const likes = (a: string, b: string) => ({
      subject_entity: `person:${a}`,
      key: "likes",
      value_entity: "person:cy",
      about_entity: `person:${b}`,
    });
    await g.insert.facts(
      {
        entities: ["ann", "bob", "cy", "dee", "eve", "fay"].map((name) => ({ type: "Person", name })),
        relations: [{ id: "relation:k", from_entity: "person:ann", type: "KNOWS", to_entity: "person:bob" }],
        preferences: [likes("ann", "dee"), likes("bob", "eve"), likes("dee", "ann")],
        decisions: [{ title: "Go", actor_entity: "person:ann", outcome_entity: "person:bob", steps: ["relation:k"] }],
      },
      { source_id: "a" },
    );
    await g.insert.sync({ "z.md": "hello" }, { folder: "q" });
    for (const [id, mark] of [
      ["person:eve", "merge_to"],
      ["person:fay", "retype_to"],
    ] as const) {
      const row = (await g.store.getNode(g.namespace, "Entity", id))!;
      await g.store.upsertNode(g.namespace, "Entity", id, { ...row, [mark]: "person:ann" });
    }
  };
  const reads = async (g: SelfGraph): Promise<unknown[]> => {
    const wanted = ["person:ann", "person:bob", "person:dee", "q"];
    const found: unknown[] = [];
    for (const [key, label] of FIELDS) {
      if (label !== "Profile") found.push(await g.store.matchNodes(g.namespace, label, { any_of: { [key]: wanted } }));
      for (const value of wanted) {
        found.push(
          label === "Profile"
            ? await g.store.matchEdges(g.namespace, { from_label: label, equals: { [key]: value, key: "likes" } })
            : await g.store.matchNodes(g.namespace, label, { equals: { [key]: value } }),
        );
      }
    }
    return found;
  };

  it.each(["", " WITHOUT ROWID"])("are read by a filter on such a field, as a scan finds it%s", async (earlier) => {
    if (earlier) inFile((db) => db.exec(`CREATE TABLE nodes(ns, id, label, doc, PRIMARY KEY(ns, id))${earlier}`));
    const [g, store] = open();
    await load(g);
    expect([...indexes().keys()]).toEqual(earlier ? [] : NAMES);
    const inner = store as unknown as { rareIndex(name: string): boolean };
    const used = new Set<string>();
    const has = inner.rareIndex.bind(store);
    inner.rareIndex = (name) => has(name) && Boolean(used.add(name));
    const indexed = await reads(g);
    expect([...used]).toEqual(NAMES);
    expect([...indexes().keys()]).toEqual(NAMES);
    expect(indexed.filter((rows) => (rows as unknown[]).length).length).toBeGreaterThan(12);
    inner.rareIndex = () => false;
    expect(await reads(g)).toEqual(indexed);
    await g.close();
  });

  it("are built in an earlier file when a read needs one, without waiting", async () => {
    const [first] = open();
    await load(first);
    const found = await reads(first);
    await first.close();
    inFile((db) => NAMES.forEach((name) => void db.exec(`DROP INDEX ${name}`)));
    const [reader] = open({ read_only: true });
    expect(await reads(reader)).toEqual(found);
    await reader.close();
    const [g, store] = open();
    await store.initialize();
    expect(indexes().size).toBe(0);
    const writer = new sqlite!.DatabaseSync(join(dir, "g.sqlite"));
    writer.exec("BEGIN IMMEDIATE");
    expect(await reads(g)).toEqual(found);
    writer.exec("ROLLBACK");
    writer.close();
    expect(indexes().size).toBe(0);
    expect((await g.preferences.list("person:ann")).items).toHaveLength(1);
    expect([...indexes().keys()]).toEqual(["edges_subject_entity"]);
    expect(await reads(g)).toEqual(found);
    expect([...indexes().keys()]).toEqual(NAMES);
    await g.close();
  });

  it("let a broken row stop no write, and fail a filter as a scan does", async () => {
    const [g, store] = open();
    await load(g);
    inFile((db) => {
      db.exec("DROP INDEX nodes_source_id; DROP INDEX nodes_target_id");
      db.exec("UPDATE nodes SET doc = '{' WHERE id = 'person:cy'");
      db.exec("UPDATE edges SET doc = '{' WHERE json_extract(doc, '$.subject_entity') = 'person:bob'");
    });
    const errors = async (): Promise<string[]> => {
      const found: string[] = [];
      for (const call of [
        () => g.preferences.list("person:ann"),
        () => store.matchNodes(g.namespace, "Entity", { equals: { merge_to: "person:nobody" } }),
        () => store.matchNodes(g.namespace, "Entity", { any_of: { retype_to: ["person:ann"] } }),
      ]) {
        found.push(await call().then(JSON.stringify, String));
      }
      return found;
    };
    const indexed = await errors();
    expect([...indexes().keys()]).toEqual(NAMES);
    expect(indexed.every((text) => text.startsWith("StoreError"))).toBe(true);
    expect(await store.matchNodes(g.namespace, "Source", { equals: { sync_folder: "q" } })).toHaveLength(1);
    (store as unknown as { rareIndex(name: string): boolean }).rareIndex = () => false;
    expect(await errors()).toEqual(indexed);
    await g.close();
  });

  const bothWays = async (store: SQLiteStore, call: () => Promise<unknown[]>): Promise<unknown[]> => {
    expect([...indexes().keys()]).toEqual(NAMES);
    const indexed = await call();
    Object.defineProperty(store, "rareIndex", { value: () => false, configurable: true });
    expect(await call()).toEqual(indexed);
    Reflect.deleteProperty(store, "rareIndex");
    return indexed;
  };
  const edge = (id: string) => ({ id, revision: 1, is_current: true, subject_entity: "person:ann" });

  it("find an edge of any type that holds the field", async () => {
    const [g, store] = open();
    await load(g);
    const [profile] = await store.matchNodes(g.namespace, "Profile");
    await store.createEdges(g.namespace, "Profile", "Entity", [
      ["CUSTOM", profile!.id as string, "person:bob", { ...edge("custom:1"), ns: g.namespace }],
    ]);
    const options = { from_label: "Profile", equals: { subject_entity: "person:ann" } };
    const rows = await bothWays(store, () => store.matchEdges(g.namespace, options));
    expect(rows.map((row) => (row as { type: string }).type)).toContain("CUSTOM");
    await g.close();
  });

  it("bind each value of a filter once", async () => {
    const [g, store] = open();
    await load(g);
    const wanted = ["person:ann", ...Array.from({ length: 20_000 }, (_, i) => String(i))];
    const rows = await bothWays(store, () => store.matchNodes(g.namespace, "Entity", { any_of: { merge_to: wanted } }));
    expect(rows).toHaveLength(1);
    await g.close();
  });

  it("leave a page before a broken row as it was", async () => {
    const [g, store] = open();
    await store.initialize();
    for (const id of ["a", "m", "z"]) {
      await store.upsertNode(g.namespace, "Entity", id, { id, ns: g.namespace, merge_to: "person:ann" });
      await store.upsertNode(g.namespace, "Profile", `p:${id}`, { id: `p:${id}`, ns: g.namespace });
      await store.createEdges(g.namespace, "Profile", "Entity", [
        ["PREFERS", `p:${id}`, id, { ...edge(`edge:${id}`), ns: g.namespace }],
      ]);
    }
    inFile((db) => {
      db.exec("DROP INDEX nodes_source_id; DROP INDEX nodes_target_id");
      db.exec("UPDATE nodes SET doc = '{' WHERE id = 'z'; UPDATE edges SET doc = '{' WHERE sid = 'edge:z'");
    });
    const first = { equals: { merge_to: "person:ann" }, limit: 1 };
    expect(await bothWays(store, () => store.matchNodes(g.namespace, "Entity", first))).toHaveLength(1);
    const page = { from_label: "Profile", equals: { subject_entity: "person:ann" }, limit: 1 };
    expect(await bothWays(store, () => store.matchEdges(g.namespace, page))).toHaveLength(1);
    await g.close();
  });

  it("are the same in both SDKs", async () => {
    const [g, store] = open();
    await store.initialize();
    await g.close();
    const text = [...indexes().values()].join("\n");
    expect(createHash("sha256").update(text).digest("hex").slice(0, 16)).toBe("712beb6cb18c5f67");
  });
});
