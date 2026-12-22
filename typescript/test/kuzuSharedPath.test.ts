import { afterEach, describe, expect, it } from "vitest";
import type { Schema } from "../src/index.js";
import { KuzuStore, SelfGraph } from "../src/index.js";
import { tempKuzu, uniqueNs } from "./helpers.js";

const MAX_ONE: Schema = {
  entities: [{ name: "Person" }, { name: "Company" }],
  relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }],
};

const opened: KuzuStore[] = [];

function store(path: string): KuzuStore {
  const made = new KuzuStore(path);
  opened.push(made);
  return made;
}

it("names the store that matches the scheme", () => {
  const messageFor = (uri: string) => {
    try {
      new KuzuStore(uri);
    } catch (error) {
      return String(error);
    }
    throw new Error(`${uri} was accepted`);
  };
  expect(messageFor("bolt://u:hunter2@h:1")).toContain("Neo4jStore");
  expect(messageFor("memgraph://h:1")).toContain("Neo4jStore");
  expect(messageFor("redis://h:1")).toContain("FalkorDBStore");
  expect(messageFor("falkors://h:1")).toContain("FalkorDBStore");
  expect(messageFor("hydradb://h:1")).toContain("HydraDBStore");
  expect(messageFor("https://u:hunter2@h:1")).toContain("a server store");
});

describe("two KuzuStore instances over one database", () => {
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((s) => s.close().catch(() => undefined)));
  });

  it("share one write queue, and drop it with the database", async () => {
    const path = tempKuzu("selfgraph-shared-");
    const options = { namespace: uniqueNs("shared"), schema: MAX_ONE };
    const first = new SelfGraph(store(path), options);
    const second = new SelfGraph(store(path), options);
    await first.initialize();
    await second.initialize();
    const shared = (first.store as KuzuStore).writeQueueKey();
    expect((second.store as KuzuStore).writeQueueKey()).toBe(shared);
    await first.close();
    await second.close();
    expect(store(path).writeQueueKey()).not.toBe(shared);
  });
});
