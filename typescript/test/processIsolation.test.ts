import { afterEach, describe, expect, it } from "vitest";
import { SelfGraph } from "../src/index.js";
import type { GraphStore } from "../src/protocols.js";
import { captureLog, stubStore } from "./helpers.js";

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
  it("warns once at startup only for a store that does not isolate processes", async () => {
    expect(await warnings(new FakeStore(false))).toEqual([`warning: FakeStore ${WARNING}`]);
    expect(await warnings(new FakeStore(true))).toEqual([]);
    expect(await warnings(new FakeStore())).toEqual([]);
  });
});
