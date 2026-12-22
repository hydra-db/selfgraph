import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FalkorDBStore, HydraDBStore, Neo4jStore, type StoreError } from "../src/index.js";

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
