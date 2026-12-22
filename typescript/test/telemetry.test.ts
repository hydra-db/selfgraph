import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { buildGraph, SelfGraph } from "../src/client.js";
import { Code } from "../src/code/index.js";
import { ValidationError } from "../src/errors.js";
import { Insert } from "../src/insert.js";
import {
  countLlm,
  LLM_PROVIDERS,
  MAX_ERRORS,
  MAX_TOOLS,
  type MeasuredGraph,
  NOTICE,
  OPERATIONS,
  STORES,
  state,
  UsageReporter,
} from "../src/internal/telemetry.js";
import { traced } from "../src/internal/tracing.js";
import { callTool, close as closeMcp, configure } from "../src/mcp.js";
import { Decisions } from "../src/resources/decisions.js";
import { Entities } from "../src/resources/entities.js";
import { Maintenance } from "../src/resources/maintenance.js";
import { Preferences } from "../src/resources/preferences.js";
import { Relations } from "../src/resources/relations.js";
import { Sources } from "../src/resources/sources.js";
import { settingsFromEnv } from "../src/runtime.js";
import { KuzuStore } from "../src/stores/kuzu.js";
import { SQLiteStore } from "../src/stores/sqlite.js";
import { tempKuzu } from "./helpers.js";

vi.mock("node:os", async (importOriginal) => {
  const os = await importOriginal<typeof import("node:os")>();
  return { ...os, homedir: vi.fn(os.homedir) };
});

const PRIVATE = "PRIVATE_NAME_QUERY_PROMPT_PATH_PASSWORD";
const KEYS = [
  "schema_version",
  "report_id",
  "install_id",
  "run_id",
  "reason",
  "sent_at_unix_ms",
  "period_start_unix_ms",
  "process_started_unix_ms",
  "sdk",
  "version",
  "os",
  "arch",
  "runtime",
  "entrypoint",
  "ci",
  "store",
  "llm_provider",
  "has_schema",
  "entity_types",
  "relation_types",
  "namespaces",
  "operations",
  "results",
  "errors",
  "mcp_tools",
  "llm",
  "first_success_after_start_ms",
  "first_failure_after_start_ms",
];
const HEX32 = /^[0-9a-f]{32}$/;

let server: Server;
let url: string;
let reports: Array<Record<string, unknown>>;
let statuses: number[];
let home: string;
let stderr: string;

beforeEach(async () => {
  reports = [];
  statuses = [];
  stderr = "";
  home = mkdtempSync(join(tmpdir(), "sg-telemetry-"));
  vi.stubEnv("DO_NOT_TRACK", undefined);
  vi.stubEnv("SELFGRAPH_TELEMETRY", undefined);
  vi.stubEnv("CI", undefined);
  vi.stubEnv("HOME", home);
  state.identity = null;
  state.entrypoint = "api";
  const write = process.stderr.write.bind(process.stderr);
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown, ...rest: unknown[]) => {
    if (typeof chunk === "string" && chunk.startsWith(NOTICE)) {
      stderr += chunk;
      return true;
    }
    return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
  });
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
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const fakeGraph = (): MeasuredGraph => ({
  namespace: "default",
  store: null,
  schema: null,
  tiers: { llm: null },
  telemetry: null,
});

const newGraph = (options: ConstructorParameters<typeof SelfGraph>[1] = {}): SelfGraph =>
  new SelfGraph(new KuzuStore(tempKuzu("sg-telemetry-kuzu-")), { telemetry_url: url, ...options });

async function use(graph: SelfGraph): Promise<void> {
  await graph.insert.facts({ entities: [{ type: "Person", name: "Ada" }] });
  await graph.search("Ada");
  await expect(graph.search("")).rejects.toBeInstanceOf(ValidationError);
  await graph.entities.get("person:ada");
}

it("is on by default and reports every v2 field", async () => {
  const graph = newGraph();
  await use(graph);
  expect(reports).toEqual([]);
  await graph.close();
  expect(reports).toHaveLength(1);
  const report = reports[0]!;
  expect(Object.keys(report)).toEqual(KEYS);
  expect(report.schema_version).toBe(2);
  expect(report.reason).toBe("shutdown");
  for (const key of ["report_id", "install_id", "run_id"]) expect(report[key]).toMatch(HEX32);
  expect([report.sdk, report.entrypoint, report.ci]).toEqual(["typescript", "api", false]);
  expect(["linux", "darwin", "win32", "other"]).toContain(report.os);
  expect(["x64", "arm64", "other"]).toContain(report.arch);
  expect(report.runtime).toMatch(/^\d+\.\d+$/);
  expect([report.store, report.llm_provider, report.has_schema, report.entity_types, report.relation_types]).toEqual([
    "kuzu",
    "none",
    false,
    0,
    0,
  ]);
  expect(report.namespaces).toBe(1);
  const operations = report.operations as Record<string, number[]>;
  expect(Object.keys(operations).sort()).toEqual(["entities.get", "insert.facts", "search"]);
  expect(operations.search!.reduce((a, b) => a + b, 0)).toBe(2);
  expect(report.results).toEqual({ search: [0, 1, 0, 0] });
  expect(report.errors).toEqual({ search: { invalid_argument: 1 } });
  expect([report.mcp_tools, report.llm]).toEqual([{}, {}]);
  expect(Number.isInteger(report.first_success_after_start_ms)).toBe(true);
  expect(Number.isInteger(report.first_failure_after_start_ms)).toBe(true);
  expect(report.process_started_unix_ms as number).toBeLessThanOrEqual(report.period_start_unix_ms as number);
  expect(report.period_start_unix_ms as number).toBeLessThanOrEqual(report.sent_at_unix_ms as number);
  expect(stderr).toBe(`${NOTICE}\n`);
});

it("prints the notice once per machine on stderr and keeps the install id", async () => {
  for (let session = 0; session < 2; session++) {
    state.identity = null;
    const graph = newGraph();
    await graph.search("Ada");
    await graph.close();
  }
  const stored = JSON.parse(readFileSync(join(home, ".selfgraph", "telemetry.json"), "utf8"));
  expect(stderr).toBe(`${NOTICE}\n`);
  expect(stored).toEqual({ install_id: reports[0]!.install_id, notice_shown: true });
  expect(reports[1]!.install_id).toBe(reports[0]!.install_id);
});

it("does not fail graph operations when the receiver rejects reports", async () => {
  statuses.push(503, 503);
  const reporter = new UsageReporter(url);
  const result = {};
  await expect(reporter.measure("retrieve", fakeGraph(), async () => result)).resolves.toBe(result);
  await expect(reporter.close()).resolves.toBeUndefined();
  expect(reports).toHaveLength(2);
});

it("counts nested operations once and LLM calls by task", async () => {
  const reporter = new UsageReporter(url);
  await reporter.measure("insert.text", fakeGraph(), async () => {
    await reporter.measure("entities.get", fakeGraph(), async () => 1);
    await traced("selfgraph.llm", { "selfgraph.llm.task": "extraction" }, async () => 1);
    await expect(
      traced("selfgraph.llm", { "selfgraph.llm.task": "resolution" }, async () => {
        throw new Error(PRIVATE);
      }),
    ).rejects.toThrow(PRIVATE);
  });
  await countLlm("extraction", async () => 1);
  const report = JSON.parse(reporter.payload("shutdown")!);
  await reporter.close();
  expect(Object.keys(report.operations)).toEqual(["insert.text"]);
  expect(report.llm).toEqual({ extraction: [1, 0], resolution: [1, 1] });
});

it.skipIf(!process.getBuiltinModule?.("node:sqlite")).each([
  ["--telemetry", "false"],
  ["--telemetry-url", "RECEIVER"],
])("migrates with the CLI telemetry settings (%s)", async (flag, value) => {
  const post = vi.spyOn(UsageReporter.prototype as unknown as { post(body: string): Promise<number> }, "post");
  if (flag === "--telemetry") post.mockResolvedValue(202);
  const source = join(home, "source.db");
  const seed = new SelfGraph(new SQLiteStore(source), { telemetry: false });
  await seed.insert.facts({ entities: [{ type: "Person", name: "Ada" }] });
  await seed.close();
  vi.spyOn(process.stdout, "write").mockImplementation((_chunk: unknown, cb?: unknown) => {
    if (typeof cb === "function") cb();
    return true;
  });
  const args = [flag, value === "RECEIVER" ? url : value!];
  expect(await main([...args, "migrate", "--from", source, "--to", join(home, "target.db"), "--output", "json"])).toBe(
    0,
  );
  if (flag === "--telemetry") {
    expect(post).not.toHaveBeenCalled();
    return;
  }
  expect(reports.length).toBeGreaterThan(0);
  expect(new Set(reports.map((report) => report.entrypoint))).toEqual(new Set(["cli"]));
  const operations = new Set(reports.flatMap((report) => Object.keys(report.operations as object)));
  expect(operations).toContain("export_snapshot");
  expect(operations).toContain("import_snapshot");
});

it("caps MCP tools and errors", async () => {
  const reporter = new UsageReporter(url);
  for (let i = 0; i < MAX_TOOLS + 5; i++) reporter.countTool(`tool_${i}`);
  for (const name of [...OPERATIONS].sort()) {
    await expect(
      reporter.measure(name, fakeGraph(), async () => {
        throw new ValidationError("bad", { code: "invalid_argument" });
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  }
  const payload = reporter.payload("shutdown")!;
  await reporter.close();
  const report = JSON.parse(payload);
  expect(Object.keys(report.mcp_tools)).toHaveLength(MAX_TOOLS);
  expect(Object.values(report.errors as Record<string, object>).flatMap(Object.keys)).toHaveLength(MAX_ERRORS);
  expect(payload.length).toBeLessThan(16 * 1024);
});

it("wraps every operation method and nothing else", () => {
  const classes: Array<[{ prototype: object }, string]> = [
    [SelfGraph, ""],
    [Insert, "insert"],
    [Code, "code"],
    [Entities, "entities"],
    [Relations, "relations"],
    [Preferences, "preferences"],
    [Decisions, "decisions"],
    [Sources, "sources"],
    [Maintenance, "maintenance"],
  ];
  const wrapped = classes.flatMap(([cls, prefix]) =>
    Object.getOwnPropertyNames(cls.prototype)
      .filter((name) => /return measured\(/.test(String(Object.getOwnPropertyDescriptor(cls.prototype, name)?.value)))
      .map((name) => `${prefix ? `${prefix}.` : ""}${name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`),
  );
  expect(wrapped.sort()).toEqual([...OPERATIONS].sort());
});

it("describes the setup with fixed vocabularies", () => {
  class Custom extends KuzuStore {}
  const reporter = new UsageReporter(url);
  reporter.graph = {
    ...fakeGraph(),
    store: Object.create(Custom.prototype),
    tiers: { llm: { source: { config: { provider: "Anthropic", model: PRIVATE } } } },
    schema: { entities: [1, 2], relations: [1] },
  };
  expect(reporter.setup()).toEqual({
    store: "kuzu",
    llm_provider: "anthropic",
    has_schema: true,
    entity_types: 2,
    relation_types: 1,
  });
  reporter.graph = { ...fakeGraph(), store: {}, tiers: { llm: {} } };
  expect([reporter.setup().store, reporter.setup().llm_provider]).toEqual(["other", "other"]);
  expect(LLM_PROVIDERS.has("anthropic")).toBe(true);
  expect(Object.values(STORES)).toEqual(expect.arrayContaining(["sqlite", "kuzu", "neo4j", "pg_hydradb"]));
});

it("passes CLI, environment and MCP settings through", async () => {
  vi.stubEnv("SELFGRAPH_TELEMETRY_URL", url);
  const store = new KuzuStore(tempKuzu("sg-telemetry-cli-"));
  const off = buildGraph(settingsFromEnv({ telemetry: "false" }), store);
  await off.search("Ada");
  await off.close();
  expect(reports).toEqual([]);
  expect(() => buildGraph(settingsFromEnv({ telemetry: "maybe" }), store)).toThrow(/telemetry must be true or false/);
  vi.spyOn(SelfGraph, "connect").mockImplementation((settings) =>
    buildGraph(settingsFromEnv(settings), new KuzuStore(tempKuzu("sg-telemetry-cli-"))),
  );
  let printed = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown, cb?: unknown) => {
    printed += String(chunk);
    if (typeof cb === "function") cb();
    return true;
  });
  expect(await main(["--telemetry-url", url, "search", "Ada", "--output", "json"])).toBe(0);
  expect(printed).toContain('"hits"');
  expect(printed).not.toContain(NOTICE);
  expect(reports).toHaveLength(1);
  expect(reports[0]!.entrypoint).toBe("cli");
  state.entrypoint = "api";
  await configure(settingsFromEnv({}));
  try {
    expect((await callTool("search", { query: "Ada" })).isError).toBe(false);
    expect((await callTool("use_namespace", { namespace: PRIVATE })).isError).toBe(false);
    expect((await callTool("search", { query: "Ada" })).isError).toBe(false);
  } finally {
    await closeMcp();
  }
  expect(reports).toHaveLength(2);
  const report = reports[1]!;
  expect((report.operations as Record<string, number[]>).search!.reduce((a, b) => a + b, 0)).toBe(2);
  expect(report.mcp_tools).toEqual({ search: 2, use_namespace: 1 });
  expect(report.namespaces).toBe(2);
  expect(JSON.stringify(reports)).not.toContain(PRIVATE);
});
