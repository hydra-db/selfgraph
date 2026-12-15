import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FalkorDBStore, HydraDBStore, KuzuStore, SelfGraph, SQLiteStore } from "../src/index.js";
import type { GraphStore } from "../src/protocols.js";
import { captureLog, stubStore, tempDir } from "./helpers.js";

const WARNING =
  "isolates writes only within one store object in one process; writers in other processes or " +
  "on other store objects for the same graph can exceed max_count and lose merges, so route writes " +
  "through one store object (docs/backends.md#concurrency)";

const sqlite = process.getBuiltinModule?.("node:sqlite");
const dir = tempDir("selfgraph-isolation-");
const closing: { close(): Promise<void> }[] = [];

afterEach(async () => {
  while (closing.length) await closing.pop()?.close();
});

class FakeStore {
  constructor(readonly isolatesProcesses?: boolean) {}

  async initialize(): Promise<void> {}

  async getNode(): Promise<null> {
    return null;
  }

  async matchEdges(): Promise<never[]> {
    return [];
  }

  async matchNodes(): Promise<never[]> {
    return [];
  }
}

async function warnings(store: FakeStore | GraphStore): Promise<string[]> {
  const full = stubStore(store);
  const { logged } = await captureLog(async () => {
    const first = new SelfGraph(full);
    await first.initialize();
    await first.initialize();
    await new SelfGraph(full, { namespace: "other" }).relations.list();
  });
  return logged;
}

describe("process isolation warning", () => {
  it("marks every server and Kuzu auto-commit store as isolating processes", () => {
    const stores = [
      new FalkorDBStore("localhost", 1, { graph: "unused" }),
      new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] }),
      new KuzuStore(":memory:"),
    ];
    closing.push(...stores);
    expect(stores.map((s) => s.isolatesProcesses)).toEqual([true, true, true]);
  });

  it("warns once at startup only for a store that does not isolate processes", async () => {
    expect(await warnings(new FakeStore(false))).toEqual([`warning: FakeStore ${WARNING}`]);
    expect(await warnings(new FakeStore(true))).toEqual([]);
    expect(await warnings(new FakeStore())).toEqual([]);
  });
});

describe.skipIf(sqlite === undefined)("SQLite process isolation", () => {
  it("does not warn for a SQLite store, which isolates processes", async () => {
    expect(new SQLiteStore(":memory:").isolatesProcesses).toBe(true);
    for (const path of [":memory:", join(dir, "graph.sqlite")]) {
      const store = new SQLiteStore(path);
      closing.push(store);
      expect(await warnings(store)).toEqual([]);
    }
  });

  it("queues writes from two SQLite store objects on one file instead of waiting on its lock", async () => {
    const path = join(dir, "shared.sqlite");
    const [a, b] = [new SelfGraph(new SQLiteStore(path)), new SelfGraph(new SQLiteStore(path))];
    closing.push(a, b);
    await a.initialize();
    await b.initialize();
    await a.entities.create("Ann", "Person");
    const started = Date.now();
    const writes = await Promise.allSettled(
      [a, b, a, b].map((g, i) => g.entities.update("person:ann", { aliases: [`Ann ${i}`] })),
    );
    expect(writes.map((w) => w.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "fulfilled"]);
    expect(Date.now() - started).toBeLessThan(4000);
  });
});
