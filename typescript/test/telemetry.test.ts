import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { buildGraph, SelfGraph } from "../src/client.js";
import { ValidationError } from "../src/errors.js";
import { telemetryUrl, UsageReporter } from "../src/internal/telemetry.js";
import { callTool, close as closeMcp, configure } from "../src/mcp.js";
import type { GraphStore } from "../src/protocols.js";
import { settingsFromEnv } from "../src/runtime.js";

let server: Server;
let url: string;
let reports: Array<Record<string, unknown>>;
let statuses: number[];

beforeEach(async () => {
  reports = [];
  statuses = [];
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      reports.push(JSON.parse(body));
      res.writeHead(statuses.shift() ?? 202, { "Content-Length": "0", Location: "/redirected" });
      res.end();
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/usage`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  vi.restoreAllMocks();
});

it.each([false, undefined])("disabled telemetry (%s) starts no worker or requests", async (telemetry) => {
  const timer = vi.spyOn(globalThis, "setInterval");
  const store = { initialize: vi.fn(), close: vi.fn() } as unknown as GraphStore;
  const graph = new SelfGraph(store, { telemetry, telemetry_url: url });
  await expect(graph.search("")).rejects.toBeInstanceOf(ValidationError);
  await graph.close();
  expect(reports).toEqual([]);
  expect(timer).not.toHaveBeenCalled();
});

it("sends only allowlisted counts from the public API", async () => {
  const secret = "PRIVATE_NAME_QUERY_PROMPT_PARAMETER_PATH_PASSWORD";
  const store = {
    initialize: vi.fn(async () => {
      throw new Error(secret);
    }),
    close: vi.fn(),
  } as unknown as GraphStore;
  const graph = new SelfGraph(store, { namespace: secret, telemetry: true, telemetry_url: url });
  await expect(graph.search("")).rejects.toBeInstanceOf(ValidationError);
  await expect(graph.search(secret)).rejects.toThrow(secret);
  expect(reports).toEqual([]);
  await graph.close();
  await graph.close();
  expect(reports).toHaveLength(1);
  const report = reports[0]!;
  expect(Object.keys(report).sort()).toEqual(
    ["schema_version", "sdk", "version", "os", "arch", "operations", "errors"].sort(),
  );
  expect(report.schema_version).toBe(1);
  expect(report.sdk).toBe("typescript");
  const operations = report.operations as Record<string, number[]>;
  expect(Object.keys(operations)).toEqual(["search"]);
  expect(operations.search!.reduce((a, b) => a + b, 0)).toBe(2);
  expect(report.errors).toEqual({ invalid_argument: 1, internal_error: 1 });
  expect(JSON.stringify(report)).not.toContain(secret);
});

it.each([[503, 202], [429, 202], [400], [302]])("retries only transient failures (%s)", async (...responses) => {
  statuses.push(...responses);
  const reporter = new UsageReporter(url);
  await expect(reporter.measure("selfgraph.retrieve", async () => 42)).resolves.toBe(42);
  await reporter.close();
  expect(reports).toHaveLength(responses.length);
  expect(reports.every((report) => JSON.stringify(report) === JSON.stringify(reports[0]))).toBe(true);
});

it("does not fail graph operations when the receiver rejects reports", async () => {
  statuses.push(503, 503);
  const reporter = new UsageReporter(url);
  const result = {};
  await expect(reporter.measure("selfgraph.retrieve", async () => result)).resolves.toBe(result);
  await expect(reporter.close()).resolves.toBeUndefined();
  expect(reports).toHaveLength(2);
});

it("lets an explicit disabled setting override environment opt-in", async () => {
  const store = { initialize: vi.fn(), close: vi.fn() } as unknown as GraphStore;
  const timer = vi.spyOn(globalThis, "setInterval");
  const settings = settingsFromEnv({ telemetry: false }, { SELFGRAPH_TELEMETRY: "true", SELFGRAPH_TELEMETRY_URL: url });
  const graph = buildGraph(settings, store);
  await expect(graph.search("")).rejects.toBeInstanceOf(ValidationError);
  await graph.close();
  expect(timer).not.toHaveBeenCalled();
  expect(reports).toEqual([]);
});

it("passes CLI and MCP opt-in through their shared settings", async () => {
  const store = { initialize: vi.fn(), close: vi.fn() } as unknown as GraphStore;
  vi.spyOn(SelfGraph, "connect").mockImplementation((settings) => buildGraph(settingsFromEnv(settings), store));
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  expect(await main(["--telemetry", "true", "--telemetry-url", url, "search", ""])).toBe(2);
  expect(reports).toHaveLength(1);
  vi.spyOn(SelfGraph.prototype, "namespaces").mockResolvedValue([]);
  await configure(settingsFromEnv({ telemetry: true, telemetry_url: url }));
  try {
    const result = await callTool("search", { query: "" });
    expect(result.isError).toBe(true);
    expect((await callTool("use_namespace", { namespace: "PRIVATE_NAMESPACE" })).isError).toBe(false);
    expect((await callTool("search", { query: "" })).isError).toBe(true);
  } finally {
    await closeMcp();
  }
  expect(reports).toHaveLength(2);
  expect((reports[1]!.operations as Record<string, number[]>).search!.reduce((a, b) => a + b, 0)).toBe(2);
  expect(JSON.stringify(reports)).not.toContain("PRIVATE_NAMESPACE");
});

it("bounds shutdown when the receiver never answers", async () => {
  server.removeAllListeners("request");
  server.on("request", (req) => {
    req.resume();
  });
  const reporter = new UsageReporter(url);
  await expect(reporter.measure("selfgraph.retrieve", async () => 42)).resolves.toBe(42);
  const started = performance.now();
  await reporter.close();
  expect(performance.now() - started).toBeLessThan(2000);
});

it("periodic batches do not repeat completed counts", async () => {
  vi.useFakeTimers();
  try {
    const reporter = new UsageReporter(url);
    const post = vi
      .spyOn(reporter as unknown as { post(payload: string): Promise<number> }, "post")
      .mockResolvedValue(202);
    await reporter.measure("selfgraph.retrieve", async () => 42);
    await vi.advanceTimersByTimeAsync(60_000);
    await reporter.measure("selfgraph.search", async () => 42);
    await vi.advanceTimersByTimeAsync(60_000);
    await reporter.close();
    expect(post.mock.calls.map(([body]) => Object.keys(JSON.parse(body).operations))).toEqual([
      ["retrieve"],
      ["search"],
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it("defaults to the hosted receiver", () => {
  expect(telemetryUrl(true, null)).toBe("https://telemetry.hydradb.com/v1/selfgraph-usage");
  expect(telemetryUrl(true, "https://example.com/r")).toBe("https://example.com/r");
  expect(telemetryUrl(false, null)).toBeNull();
});
