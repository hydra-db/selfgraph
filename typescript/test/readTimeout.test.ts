import neo4j from "neo4j-driver";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FalkorDBStore, Neo4jStore, SelfGraph, StoreError, ValidationError } from "../src/index.js";

const never = (): Promise<never> => new Promise<never>(() => undefined);

vi.mock("falkordb", () => ({
  FalkorDB: {
    connect: async () => ({
      on: () => undefined,
      close: async () => undefined,
      connection: Promise.resolve({
        isReady: true,
        duplicate: () => ({
          on: () => undefined,
          connect: async () => ({
            close: async () => undefined,
            sendCommand: (args: string[]) => (args[0] === "SET" ? Promise.resolve("OK") : never()),
          }),
        }),
      }),
      selectGraph: () => ({ query: never, roQuery: never }),
    }),
  },
}));

/**
 * A neo4j driver whose server accepts every call and never answers it.
 *
 * @return (unknown): the fake driver.
 */
function stalledDriver(): unknown {
  const result = { keys: never };
  const tx = { run: () => result, commit: never, rollback: never };
  const session = { run: () => result, beginTransaction: () => tx, close: never };
  return { session: () => session, close: async () => undefined };
}

describe("read timeouts", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fails a call to a stalled Bolt or FalkorDB server after the read timeout", async () => {
    vi.spyOn(neo4j, "driver").mockReturnValue(stalledDriver() as ReturnType<typeof neo4j.driver>);
    const stores = [
      [new Neo4jStore("bolt://127.0.0.1:1", { read_timeout: 0.25 }), "bolt://127.0.0.1:1"],
      [new FalkorDBStore("127.0.0.1", 1, { read_timeout: 0.25 }), "127.0.0.1:1"],
    ] as const;
    for (const [store, server] of stores) {
      for (const [limits, seconds] of [
        [{}, "0.25"],
        [{ timeout: 1 }, "1.25"],
      ] as const) {
        const exc = await store.runCypher("RETURN 1", null, limits).catch((e: unknown) => e);
        expect(exc).toBeInstanceOf(StoreError);
        expect((exc as StoreError).code).toBe("store_unreachable");
        expect((exc as StoreError).message).toMatch(
          new RegExp(`^the server at ${server.replaceAll(".", "\\.")} sent no reply within ${seconds} seconds`),
        );
      }
    }
    const exc = await new SelfGraph(stores[0][0]).insert
      .facts({ entities: [{ name: "Ann", type: "Person" }] })
      .catch((e: unknown) => e);
    expect((exc as StoreError).code).toBe("store_unreachable");
    const write = await stores[1][0].transaction((tx) => tx.runCypher("CREATE (:X)")).catch((e: unknown) => e);
    expect((write as StoreError).code).toBe("store_unreachable");
    for (const bad of [0, -1, "30", true]) {
      expect(() => new FalkorDBStore("127.0.0.1", 1, { read_timeout: bad as number })).toThrow(ValidationError);
    }
  });
});
