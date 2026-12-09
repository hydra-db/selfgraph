import { afterEach, describe, expect, it } from "vitest";
import { FalkorDBStore, HydraDBStore, KuzuStore, SelfGraph } from "../src/index.js";
import type { GraphStore } from "../src/protocols.js";
import { captureLog } from "./helpers.js";

const WARNING =
  "isolates writes only within one store object in one process; writers in other processes or " +
  "on other store objects for the same graph can exceed max_count and lose merges, so route writes " +
  "through one store object (docs/backends.md#concurrency)";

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
}

async function warnings(store: FakeStore): Promise<string[]> {
  const { logged } = await captureLog(async () => {
    const first = new SelfGraph(store as unknown as GraphStore);
    await first.initialize();
    await first.initialize();
    await new SelfGraph(store as unknown as GraphStore, { namespace: "other" }).relations.list();
  });
  return logged;
}

describe("process isolation warning", () => {
  it("marks only Kuzu among auto-commit stores as isolating processes", () => {
    const stores = [
      new FalkorDBStore("localhost", 1, { graph: "unused" }),
      new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] }),
      new KuzuStore(":memory:"),
    ];
    closing.push(...stores);
    expect(stores.map((s) => s.isolatesProcesses)).toEqual([false, false, true]);
  });

  it("warns once at startup only for a store that does not isolate processes", async () => {
    expect(await warnings(new FakeStore(false))).toEqual([`warning: FakeStore ${WARNING}`]);
    expect(await warnings(new FakeStore(true))).toEqual([]);
    expect(await warnings(new FakeStore())).toEqual([]);
  });
});
