import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HydraDBCloudStore, TransientError } from "../src/index.js";
import { checkSettings, DEFAULT_SETTINGS } from "../src/runtime.js";

const KEY = "sk-test-secret";

interface Sent {
  to: unknown[];
  size: number;
  query: string;
  params: Record<string, unknown>;
}
type Answer = () => [number | null, unknown];

const servers: Server[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

/**
 * Start a local query API and a store on it; a null status drops the connection.
 *
 * @param answer (Answer): the status and reply for each request.
 * @return (object): the requests received, the server and the store.
 */
async function api(answer: Answer) {
  const sent: Sent[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const request = JSON.parse(raw.toString());
    const to = [req.url, req.headers.authorization, request.database, request.collection];
    sent.push({ ...request, to, size: raw.length });
    const [status, reply] = answer();
    if (status === null) req.socket.destroy();
    else res.writeHead(status).end(JSON.stringify(reply));
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const uri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { sent, server, store: new HydraDBCloudStore("acme", { api_key: KEY, uri }) };
}

const rows = (...data: unknown[]): [number, unknown] => [200, { success: true, data }];

describe("HydraDBCloudStore", () => {
  it("projects a node's properties and keeps its own id", async () => {
    const { sent, store } = await api(() => rows({ n: { id: "person:ann", name: "Ann", _keys: ["ann"] } }));
    expect(await store.getNode("default", "Entity", "person:ann")).toEqual({ id: "person:ann", name: "Ann" });
    expect(sent[0]!.to).toEqual(["/byog/query", `Bearer ${KEY}`, "acme", "selfgraph"]);
  });

  it("splits a write over the request limit", async () => {
    const { sent, store } = await api(() => rows());
    const ids = Array.from({ length: 20 }, (_, i) => `c${i}`);
    await store.upsertNodes(
      "default",
      "Chunk",
      ids.map((id) => [id, { id, text: "é".repeat(20_000) }]),
    );
    expect(sent.flatMap((r) => (r.params.rows as { id: string }[]).map((row) => row.id))).toEqual(ids);
    expect(sent.length).toBeGreaterThan(1);
    expect(Math.max(...sent.map((r) => r.size))).toBeLessThanOrEqual(256 * 1024);
  });

  it.each([
    [0, "store_unreachable", false],
    [400, "cypher_run_limit", false],
    [401, "store_auth_failed", false],
    [402, "plan_limit", false],
    [403, "store_auth_failed", false],
    [404, "database_not_found", false],
    [413, "write_too_large", false],
    [429, "store_busy", true],
    [500, "store_busy", true],
    [null, "connection_lost", true],
  ])("gives HTTP %s the code %s and never shows the key", async (status, code, transient) => {
    const message = "over the execution time budget";
    const { server, store } = await api(() => [status, { detail: { error_code: "X", message } }]);
    if (status === 0) await new Promise((closed) => server.close(closed));
    const exc = await store.getNode("default", "Entity", "x").catch((e) => e);
    expect(exc.code).toBe(code);
    expect(exc instanceof TransientError).toBe(transient);
    if (status) expect(exc.message).toContain(message);
    expect(inspect([exc, store], { depth: 9 })).not.toContain(KEY);
  });

  it("waits for the write lease and frees it", async () => {
    const free = [false, true];
    const { sent, store } = await api(() => (free.shift() ? rows({ holder: "me" }) : rows()));
    const write = () => store.transaction((tx) => tx.upsertNode("default", "Entity", "x", { id: "x" }));
    await write();
    const holders = [sent[0], sent[1], sent[3]].map((r) => r!.params.holder);
    expect(new Set(holders).size).toBe(1);
    expect(sent[3]!.query).toMatch(/l.until = 0$/);
    vi.useFakeTimers({ toFake: ["Date"] });
    setTimeout(() => vi.setSystemTime(Date.now() + 60_000), 50);
    await expect(write()).rejects.toMatchObject({ code: "write_conflict" });
  });

  it("opens a ready collection with one request", async () => {
    const { sent, store } = await api(() => rows({ id: "backfilled" }));
    await store.initialize();
    expect(sent).toHaveLength(1);
  });

  it.each([
    [{ auth: ["neo4j", KEY] as [string, string] }, "auth"],
    [{ auth: `${KEY}\n` }, "auth"],
    [{ database: null }, "database"],
    [{ uri: "http://api.hydradb.com" }, "uri"],
    [{ uri: `https://${KEY}@api.hydradb.com` }, "uri"],
  ])("checks the settings %o before any request", (given, field) => {
    const valid = { ...DEFAULT_SETTINGS, store: "hydradb-cloud", auth: KEY, database: "acme" };
    checkSettings(valid);
    const check = () => checkSettings({ ...valid, ...given });
    expect(check).toThrow(expect.objectContaining({ code: "invalid_setting", field }));
    expect(check).not.toThrow(KEY);
  });
});
