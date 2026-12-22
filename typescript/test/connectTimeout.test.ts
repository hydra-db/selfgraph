import { inspect } from "node:util";
import neo4j from "neo4j-driver";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FalkorDBStore, HydraDBStore, Neo4jStore, PgHydraDBStore, SelfGraph, type StoreError } from "../src/index.js";

const falkor = vi.hoisted(() => ({
  options: [] as Record<string, unknown>[],
  connect: null as null | (() => Promise<unknown>),
}));

vi.mock("falkordb", () => ({
  FalkorDB: {
    connect: async (options: Record<string, unknown>) => {
      falkor.options.push(options);
      if (falkor.connect) return falkor.connect();
      throw new Error("connection refused");
    },
  },
}));

describe("connect timeouts", () => {
  afterEach(() => {
    falkor.options.length = 0;
    falkor.connect = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps store passwords out of inspect and JSON and still hands them to the driver", async () => {
    const driver = vi.spyOn(neo4j, "driver");
    const stores = [
      new Neo4jStore("bolt://neo4j:hunter2@127.0.0.1:1"),
      new HydraDBStore("bolt://neo4j:hunter2@127.0.0.1:1"),
      new PgHydraDBStore("postgresql://me:hunter2@127.0.0.1:1/db", { graph: "g" }),
      new FalkorDBStore("127.0.0.1", 1, { username: "me", password: "hunter2" }),
    ];
    for (const store of stores) {
      const graph = new SelfGraph(store);
      for (const shown of [inspect(store), inspect(graph, { depth: 4 }), JSON.stringify(store)]) {
        expect(shown).not.toContain("hunter2");
      }
      expect(inspect(store)).toContain("SecretStr('**********')");
    }
    expect(driver.mock.calls.map((call) => call[0])).toEqual([
      "bolt://neo4j:hunter2@127.0.0.1:1",
      "bolt://neo4j:hunter2@127.0.0.1:1",
    ]);
    const exc = await stores[3]!.runCypher("RETURN 1").catch((e: unknown) => e);
    expect((exc as StoreError).code).toBe("store_unreachable");
    expect(falkor.options.at(-1)).toMatchObject({ username: "me", password: "hunter2" });
    await Promise.all(stores.map((store) => store.close()));
  });

  it("keeps a Bolt auth password out of inspect and JSON after the driver has tried to connect", async () => {
    for (const store of [
      new Neo4jStore("bolt://127.0.0.1:1", { auth: ["neo4j", "hunter2"] }),
      new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "hunter2"] }),
    ]) {
      await store.runCypher("RETURN 1").catch(() => undefined);
      for (const shown of [inspect(store, { depth: Infinity }), JSON.stringify(store)]) {
        expect(shown).not.toContain("hunter2");
      }
      await store.close();
    }
  });

  it("gives FalkorDB a 10 second connect timeout unless the caller sets one", async () => {
    for (const [options, expected] of [
      [{}, 10_000],
      [{ socket: { connectTimeout: 250 } }, 250],
    ] as const) {
      const store = new FalkorDBStore("127.0.0.1", 1, options);
      const exc = await store.runCypher("RETURN 1").catch((e: unknown) => e);
      expect((exc as StoreError).code).toBe("store_unreachable");
      expect(falkor.options.at(-1)?.socket).toMatchObject({ host: "127.0.0.1", port: 1, connectTimeout: expected });
      await store.close();
    }
  });
});
