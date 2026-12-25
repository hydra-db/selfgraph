import { EventEmitter } from "node:events";
import net from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { CypherStore, FalkorDBStore, SelfGraph, StoreError, TransientError } from "../src/index.js";

const client = vi.hoisted(() => {
  const { EventEmitter: Emitter } = require("node:events") as typeof import("node:events");
  const lease = { on: () => undefined, sendCommand: async () => 1, close: async () => undefined };
  const state = {
    failure: new Error("Socket closed unexpectedly"),
    isReady: true,
    answer: null as ((query: string) => Promise<unknown>) | null,
    duplicate: () => ({ ...lease, connect: async () => lease }),
  };
  return Object.assign(new Emitter(), {
    state,
    close: async () => undefined,
    connection: Promise.resolve(state),
    selectGraph: () => ({ query: (query: string) => state.answer?.(query) ?? Promise.reject(state.failure) }),
  });
});

vi.mock("falkordb", () => ({ FalkorDB: { connect: async () => client } }));

/**
 * Answer as a FalkorDB graph holding one preference, with floats at 15 digits like its replies.
 *
 * @param drop (string | null): text of the statement that loses its reply after it ran, once the edge is gone.
 * @param held (boolean): whether the preference is stored.
 * @return (string[]): the statements sent, filled as they run.
 */
function servePreference(drop: string | null, held = true): string[] {
  const sent: string[] = [];
  let left = drop;
  client.state.answer = async (query) => {
    sent.push(query);
    let row: Record<string, unknown> | null = null;
    if (held && query.includes("RETURN k.label AS label, k.src AS src")) {
      row = { label: "Profile", src: "profile:person:ana" };
    } else if (held && query.includes("type(r) AS t")) {
      const properties = {
        id: "preference:1",
        ns: "t",
        revision: 1,
        is_current: true,
        subject_entity: "person:ana",
        key: "drink",
        strength: Number((0.1 + 0.2).toPrecision(15)),
        created_at: "2026-01-01T00:00:00+00:00",
      };
      const r = { relationshipType: "PREFERS", properties };
      row = { r, from_e: "profile:person:ana", to_e: "drink:tea", t: "PREFERS" };
    } else if (query.includes("DELETE r")) {
      row = { n: Number(held) };
      held = false;
    }
    if (left !== null && query.includes(left) && !held) {
      left = null;
      throw client.state.failure;
    }
    return { headers: Object.keys(row ?? {}), data: row ? [row] : [] };
  };
  return sent;
}

afterEach(() => {
  client.state.answer = null;
});

it("reports what a FalkorDB delete whose reply was lost deleted", async () => {
  for (const drop of ["DELETE r", "WriteGeneration"]) {
    servePreference(drop);
    const graph = new SelfGraph(new FalkorDBStore(), { namespace: "t" });
    expect((await graph.preferences.delete("preference:1")).deleted_preference_versions).toBe(1);
    await graph.close();
  }
  const store = new FalkorDBStore();
  const step = ["DecisionTrace", "decision:1", "DecisionStep", "step:1", { id: "hasstep:1" }] as const;
  for (const [drop, call] of [
    ["CREATE (:X)", () => store.runCypher("CREATE (:X)")],
    ["CREATE (a)-[", () => store.createEdge("t", "HAS_STEP", ...step)],
  ] as const) {
    const sent = servePreference(drop, false);
    await expect(call()).rejects.toBeInstanceOf(TransientError);
    expect(sent.filter((query) => query.includes(drop))).toHaveLength(1);
  }
  let tries = 0;
  client.state.answer = async () => {
    if (++tries === 1) throw client.state.failure;
    client.state.isReady = false;
    client.emit("error", Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:6379"), { code: "ECONNREFUSED" }));
    throw new Error("");
  };
  const lost = await store.getNode("t", "Entity", "person:ana").catch((e: unknown) => e);
  client.state.isReady = true;
  expect([(lost as TransientError).code, tries]).toEqual(["connection_lost", 2]);
  await store.close();
});

it("writes no new version for a strength FalkorDB returns rounded", async () => {
  const sent = servePreference(null);
  const graph = new SelfGraph(new FalkorDBStore(), { namespace: "t" });
  expect((await graph.preferences.update("preference:1", { strength: 0.1 + 0.2 })).revision).toBe(1);
  expect(sent.some((query) => query.includes("MERGE (a)-[r:"))).toBe(false);
  await graph.close();
});

it("keeps the process up and reports a retryable error when an open FalkorDB connection drops", async () => {
  expect(client).toBeInstanceOf(EventEmitter);
  const store = new FalkorDBStore("127.0.0.1", 6379);
  const exc = await store.runCypher("RETURN 1").catch((e: unknown) => e);
  expect(() => client.emit("error", new Error("Socket closed unexpectedly"))).not.toThrow();
  expect(exc).toBeInstanceOf(TransientError);
  expect([(exc as TransientError).code, (exc as TransientError).retryable, (exc as TransientError).message]).toEqual([
    "connection_lost",
    true,
    "lost the connection to FalkorDB at 127.0.0.1:6379: Socket closed unexpectedly",
  ]);
  await store.close();
});

it("reports a server that refuses or closes a new connection as unreachable, not as a dropped one", async () => {
  const store = new FalkorDBStore("127.0.0.1", 6379);
  await store.runCypher("RETURN 1").catch(() => undefined);
  Object.assign(client.state, { failure: new Error(""), isReady: false });
  client.emit("error", Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:6379"), { code: "ECONNREFUSED" }));
  const exc = await store.runCypher("RETURN 1").catch((e: unknown) => e);
  Object.assign(client.state, { failure: new Error("Socket closed unexpectedly"), isReady: true });
  expect(exc).toBeInstanceOf(StoreError);
  expect([(exc as StoreError).code, (exc as StoreError).retryable, (exc as StoreError).message]).toEqual([
    "store_unreachable",
    false,
    "failed connecting to FalkorDB at 127.0.0.1:6379: connection refused",
  ]);
  await store.close();
  const server = net.createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  const bolt = new CypherStore(`bolt://127.0.0.1:${port}`, { auth: ["neo4j", "x"] });
  try {
    const closed = await bolt.runCypher("RETURN 1").catch((e: unknown) => e);
    expect(closed).toBeInstanceOf(StoreError);
    expect([
      (closed as StoreError).constructor.name,
      (closed as StoreError).code,
      (closed as StoreError).retryable,
    ]).toEqual(["StoreError", "store_unreachable", false]);
  } finally {
    await bolt.close();
    server.close();
  }
});
