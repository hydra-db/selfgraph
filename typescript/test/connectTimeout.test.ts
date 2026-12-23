import { createServer, type Server, type Socket } from "node:net";
import { inspect } from "node:util";
import neo4j from "neo4j-driver";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FalkorDBStore, HydraDBStore, Neo4jStore, PgHydraDBStore, SelfGraph, StoreError } from "../src/index.js";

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

/**
 * Listen on a local port that takes connections and never answers them.
 *
 * @return (Promise<{ server: Server; port: number; held: Socket[] }>): the server, its port, and the held sockets.
 */
async function silentPort(): Promise<{ server: Server; port: number; held: Socket[] }> {
  const held: Socket[] = [];
  const server = createServer({ pauseOnConnect: true }, (socket) => held.push(socket));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return { server, port: typeof address === "object" && address ? address.port : 0, held };
}

describe("connect timeouts", () => {
  afterEach(() => {
    falkor.options.length = 0;
    falkor.connect = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("passes the Bolt timeouts to the driver in seconds, with a 10 second default", async () => {
    const driver = vi.spyOn(neo4j, "driver");
    for (const [options, timeouts] of [
      [{}, [10_000, 10_000]],
      [{ connectionTimeout: 2.5 }, [2_500, 10_000]],
      [{ connectionTimeout: 10, connectionAcquisitionTimeout: 30 }, [10_000, 30_000]],
    ] as const) {
      await new Neo4jStore("bolt://127.0.0.1:1", options).close();
      const config = driver.mock.lastCall?.[2];
      expect([config?.connectionTimeout, config?.connectionAcquisitionTimeout]).toEqual(timeouts);
    }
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

  it("gives up on a server that never answers after the timeout in seconds", async () => {
    const { server, port, held } = await silentPort();
    const options = { connectionTimeout: 1, connectionAcquisitionTimeout: 1 };
    const graph = new SelfGraph(new Neo4jStore(`bolt://127.0.0.1:${port}`, options));
    const started = Date.now();
    try {
      const exc = await graph.entities.list().catch((e: unknown) => e);
      const elapsed = Date.now() - started;
      expect(exc).toBeInstanceOf(StoreError);
      expect((exc as StoreError).code).toBe("store_unreachable");
      expect(elapsed).toBeGreaterThanOrEqual(900);
      expect(elapsed).toBeLessThan(8_000);
    } finally {
      await graph.close();
      for (const socket of held) socket.destroy();
      server.close();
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

  it("bounds the whole FalkorDB connect, retries included, by the connect timeout", async () => {
    await new FalkorDBStore("127.0.0.1", 1).runCypher("RETURN 1").catch(() => undefined);
    vi.useFakeTimers();
    const close = vi.fn(async () => undefined);
    let resolveLate: (client: unknown) => void = () => undefined;
    falkor.connect = () =>
      new Promise((resolve) => {
        resolveLate = resolve;
      });
    for (const [options, bound] of [
      [{}, 10_000],
      [{ socket: { connectTimeout: undefined } }, 10_000],
      [{ socket: { connectTimeout: 250 } }, 250],
    ] as const) {
      const store = new FalkorDBStore("127.0.0.1", 1, options);
      let settled: unknown = null;
      const pending = store.runCypher("RETURN 1").then(
        () => "resolved",
        (e: unknown) => e,
      );
      void pending.then((value) => {
        settled = value;
      });
      await vi.advanceTimersByTimeAsync(bound - 1);
      expect(settled).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBeInstanceOf(StoreError);
      expect((settled as StoreError).code).toBe("store_unreachable");
      expect((settled as StoreError).message).toBe(
        "failed connecting to FalkorDB at 127.0.0.1:1: Timeout connecting to server",
      );
      resolveLate({ close, selectGraph: () => ({}) });
      await vi.advanceTimersByTimeAsync(0);
      await store.close();
    }
    expect(close).toHaveBeenCalledTimes(3);
  });
});
