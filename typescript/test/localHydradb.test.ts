import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildGraph } from "../src/client.js";
import { StoreError } from "../src/index.js";
import { pyRepr } from "../src/internal/py.js";
import {
  buildStore,
  checkSettings,
  DEFAULT_SETTINGS,
  defaultStorePath,
  resolvedKind,
  storeKind,
} from "../src/runtime.js";
import { HydraDBStore } from "../src/stores/hydradb.js";
import {
  canStartNode,
  DOCKER_LIMITS,
  ensureNode,
  LocalHydraDBStore,
  nodePort,
  nodeToken,
} from "../src/stores/localHydradb.js";
import { SQLiteStore } from "../src/stores/sqlite.js";
import { tempDir } from "./helpers.js";

const FAKE_NODE = `#!${process.execPath}
const { writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const [host, port] = process.env.GRAPH_BOLT_ADDR.split(":");
const seen = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => ["GRAPH_", "LOCAL_", "CLOUD_", "RUST_MIN"].some((p) => k.startsWith(p))),
);
writeFileSync(join(dirname(process.env.LOCAL_PATH), "env.json"), JSON.stringify(seen));
const server = require("node:net").createServer((socket) => {
  socket.once("data", () => socket.end(Buffer.alloc(4), () => server.close()));
});
server.listen(Number(port), host);
setTimeout(() => process.exit(0), 30000).unref();
`;

const sqlite = process.getBuiltinModule?.("node:sqlite");
let bin = "";

beforeEach(() => {
  const home = tempDir("selfgraph-local-");
  const app = join(home, "app");
  bin = join(home, "bin");
  mkdirSync(join(app, ".git"), { recursive: true });
  mkdirSync(bin);
  for (const key of ["HOME", "USERPROFILE"]) vi.stubEnv(key, home);
  vi.stubEnv("PATH", bin);
  vi.stubEnv("SELFGRAPH_STORE", undefined);
  vi.stubEnv("SELFGRAPH_URI", undefined);
  vi.spyOn(process, "cwd").mockReturnValue(app);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("opens this project's local HydraDB node when no store is set", async () => {
  const folder = defaultStorePath("hydradb");
  expect([storeKind(DEFAULT_SETTINGS), folder.endsWith(".hydradb")]).toEqual(["hydradb", true]);
  const store = buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb" })) as LocalHydraDBStore;
  expect([store instanceof LocalHydraDBStore, store.folder, store.start]).toEqual([true, folder, true]);
  const off = buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "0" }));
  expect((off as LocalHydraDBStore).start).toBe(false);
  expect(store.port).toBe(nodePort(folder));
  expect(store.port >= 21000 && store.port < 30000).toBe(true);
  const ports = ["app", "ünï"].map((name) => nodePort(`/home/u/.selfgraph/projects/${name}-0123456789ab.hydradb`));
  expect(ports).toEqual([28303, 24291]);
  const written = readFileSync(join(folder, "auth-token"), "utf8");
  expect([/^[0-9a-f]{64}\n$/.test(written), nodeToken(folder)]).toEqual([true, written.trim()]);
  if (process.platform !== "win32") expect(statSync(join(folder, "auth-token")).mode & 0o777).toBe(0o600);
  expect(readdirSync(folder).sort()).toEqual(["auth-token", "cache", "store"]);
  await store.close();
});

/**
 * The Docker command a store_not_started message names for a project's node.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's port.
 * @return (string): the command.
 */
function startCommand(folder: string, port: number): string {
  const user = process.getuid && process.getgid ? `--user ${process.getuid()}:${process.getgid()} ` : "";
  return (
    `docker run -d --rm --name selfgraph-hydradb-${port} ${user}-p 127.0.0.1:${port}:7687 ` +
    `--mount 'type=bind,"src=${folder}",dst=/data' ` +
    "-e CLOUD_PROVIDER=local -e GRAPH_ALLOW_PLAINTEXT=true -e GRAPH_NODE_LOG=warn -e RUST_MIN_STACK=33554432 " +
    "-e LOCAL_PATH=/data/store -e GRAPH_DATA_CACHE_DIR=/data/cache -e GRAPH_AUTH_TOKEN_FILE=/data/auth-token " +
    "ghcr.io/hydra-db/hydradb:0.5.0"
  );
}

it("reports a missing local node in readiness with the command that starts it", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  const graph = buildGraph({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "0" });
  const report = await graph.readiness();
  expect([report.ready, report.reachable, report.store]).toEqual([false, false, "LocalHydraDBStore"]);
  expect(report.error).toBe(
    `no HydraDB node is running for this project at bolt://127.0.0.1:${port} and start_local is off; start it ` +
      `with: ${startCommand(folder, port)}, or turn on the start_local option (or SELFGRAPH_START_LOCAL) to let ` +
      "SelfGraph start it with graph-node or docker",
  );
  const raised = await graph.initialize().catch((exc: unknown) => exc);
  expect(raised).toBeInstanceOf(StoreError);
  expect([(raised as StoreError).code, (raised as StoreError).field]).toEqual(["store_not_started", "store"]);
  await graph.close();
  const starting = buildGraph({ ...DEFAULT_SETTINGS, store: "hydradb" });
  expect((await starting.readiness()).error).toBe(
    `no HydraDB node is running for this project at bolt://127.0.0.1:${port}, and neither graph-node nor docker ` +
      "is on PATH to start one; install Docker (https://docs.docker.com/get-docker/) and retry, or use a SQLite file " +
      'instead: pass store: "sqlite" (or SELFGRAPH_STORE=sqlite)',
  );
  await starting.close();
});

it.skipIf(sqlite === undefined)(
  "leaves the project unmarked when its node does not open, so its SQLite file still opens",
  async () => {
    const graph = buildGraph(DEFAULT_SETTINGS);
    expect((await graph.readiness()).reachable).toBe(false);
    const raised = await graph.initialize().catch((exc: unknown) => exc);
    await graph.close();
    expect((raised as StoreError).code).toBe("store_not_started");
    expect(existsSync(join(defaultStorePath("hydradb"), "migrated"))).toBe(false);
    const sqlite = new SQLiteStore(defaultStorePath("sqlite"));
    await sqlite.initialize();
    await sqlite.close();
    expect(resolvedKind(DEFAULT_SETTINGS)).toBe("sqlite");
  },
);

it.skipIf(process.platform === "win32")(
  "starts a missing local node with graph-node from PATH only when asked",
  async () => {
    writeFileSync(join(bin, "graph-node"), FAKE_NODE);
    chmodSync(join(bin, "graph-node"), 0o755);
    const folder = defaultStorePath("hydradb");
    const port = nodePort(folder);
    nodeToken(folder);
    await expect(ensureNode(folder, port)).rejects.toThrow(StoreError);
    expect(existsSync(join(folder, "env.json"))).toBe(false);
    await ensureNode(folder, port, true);
    expect(JSON.parse(readFileSync(join(folder, "env.json"), "utf8"))).toEqual({
      CLOUD_PROVIDER: "local",
      GRAPH_ALLOW_PLAINTEXT: "true",
      GRAPH_NODE_LOG: "warn",
      RUST_MIN_STACK: "33554432",
      LOCAL_PATH: join(folder, "store"),
      GRAPH_DATA_CACHE_DIR: join(folder, "cache"),
      GRAPH_AUTH_TOKEN_FILE: join(folder, "auth-token"),
      GRAPH_BOLT_ADDR: `127.0.0.1:${port}`,
      GRAPH_ADVERTISED_BOLT_ADDR: `127.0.0.1:${port}`,
      GRAPH_HTTP_ADDR: "127.0.0.1:0",
      GRAPH_ADMIN_ADDR: "127.0.0.1:0",
    });
  },
);

it("reports a node that rejects the project's token as store_not_started", async () => {
  vi.spyOn(HydraDBStore.prototype, "initialize").mockRejectedValue(
    new StoreError("authentication failed", { code: "store_auth_failed" }),
  );
  const server = createServer((socket) => socket.once("data", () => socket.end(Buffer.alloc(4))));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  const store = buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb" })) as LocalHydraDBStore;
  (store as { port: number }).port = port;
  const raised = await store.initialize().catch((exc: unknown) => exc);
  server.close();
  expect([(raised as StoreError).code, (raised as StoreError).field]).toEqual(["store_not_started", "store"]);
  expect((raised as StoreError).message).toBe(
    `the node at bolt://127.0.0.1:${port} rejected this project's token, so another project's HydraDB node or ` +
      `another Bolt service holds port ${port}; stop it (a node SelfGraph started with docker is the container ` +
      `selfgraph-hydradb-${port}), then start this project's node with: ${startCommand(store.folder, port)}`,
  );
  await store.close();
});

it("never truncates or removes a token draft another thread is writing", () => {
  const folder = defaultStorePath("hydradb");
  mkdirSync(folder, { recursive: true });
  const theirs = join(folder, `auth-token.${process.pid}`);
  writeFileSync(theirs, "theirs\n");
  expect(/^[0-9a-f]{64}$/.test(nodeToken(folder))).toBe(true);
  expect([readFileSync(theirs, "utf8"), readdirSync(folder).length]).toEqual(["theirs\n", 4]);
});

it.skipIf(process.platform === "win32")("finds docker only as a file in a non-empty PATH entry", async () => {
  const app = process.cwd();
  const calls = join(bin, "calls");
  for (const name of ["docker", "graph-node"]) {
    writeFileSync(join(app, name), `#!/bin/sh\necho "${name} $1" >> ${calls}\nexit 1\n`);
    chmodSync(join(app, name), 0o755);
    mkdirSync(join(bin, name));
  }
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  vi.mocked(process.cwd).mockRestore();
  const cwd = process.cwd();
  process.chdir(app);
  try {
    for (const path of [`${bin}:`, `:${bin}`, `${bin}::${bin}`, ""]) {
      vi.stubEnv("PATH", path);
      expect(canStartNode()).toBe(false);
      const raised = await ensureNode(folder, port, true).catch((exc: unknown) => exc);
      expect((raised as StoreError).message).toContain("neither graph-node nor docker is on PATH");
    }
    expect(existsSync(calls)).toBe(false);
  } finally {
    process.chdir(cwd);
  }
});

it.skipIf(process.platform === "win32")("fails at once with docker's error when docker run fails", async () => {
  writeFileSync(
    join(bin, "docker"),
    "#!/bin/sh\nprintf 'docker: Cannot connect to the Docker daemon.\\nSee docker run --help.\\n' >&2\nexit 1\n",
  );
  chmodSync(join(bin, "docker"), 0o755);
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const raised = await ensureNode(folder, port, true).catch((exc: unknown) => exc);
  expect([(raised as StoreError).code, (raised as StoreError).message]).toEqual([
    "store_not_started",
    `docker could not start the HydraDB node for this project at bolt://127.0.0.1:${port}: docker: Cannot connect ` +
      "to the Docker daemon. See docker run --help.",
  ]);
  expect(readFileSync(join(folder, "node.log"), "utf8")).toContain("Cannot connect to the Docker daemon.");
});

it.skipIf(process.platform === "win32")("pulls a missing image with a note and a time limit", async () => {
  const calls = join(bin, "calls");
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh\necho "$1" >> ${calls}\n[ "$1" = image ] && exit "\${IMAGE_STATUS:-1}"\n` +
      `[ "$1" = pull ] && exec ${process.execPath} -e "setTimeout(() => {}, 5000)"\nexit 0\n`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  const pull = DOCKER_LIMITS.pull;
  DOCKER_LIMITS.pull = 1;
  const note = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    const folder = defaultStorePath("hydradb");
    const port = nodePort(folder);
    nodeToken(folder);
    const raised = await ensureNode(folder, port, true).catch((exc: unknown) => exc);
    expect([(raised as StoreError).code, (raised as StoreError).message]).toEqual([
      "store_not_started",
      `\`docker pull\` did not finish within 1 seconds, so the HydraDB node for this project at ` +
        `bolt://127.0.0.1:${port} did not start; check that Docker runs and can reach ghcr.io, then retry`,
    ]);
    expect(note.mock.calls.filter(([text]) => String(text).startsWith("selfgraph:"))).toEqual([
      [`selfgraph: starting this project's HydraDB node with docker at bolt://127.0.0.1:${port}\n`],
      ["selfgraph: pulling HydraDB image (~180 MB), first run only\n"],
    ]);
    expect(readFileSync(calls, "utf8").split("\n").filter(Boolean)).toEqual(["image", "pull"]);
  } finally {
    DOCKER_LIMITS.pull = pull;
    note.mockRestore();
  }
});

it("drops the write leases a killed node left when no node answers, and keeps its data", async () => {
  const folder = defaultStorePath("hydradb");
  nodeToken(folder);
  const graph = join(folder, "store", "graph", "data", "namespaces", "default", "graphs", "default");
  const lease = join(graph, "_writer_leases", "v2", "cell-0");
  const data = join(graph, "cell-0", "wal", "1.sst");
  for (const path of [lease, data]) {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "graph-node-0\nactive\n");
  }
  const server = createServer((socket) => socket.once("data", () => socket.end(Buffer.alloc(4))));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  await ensureNode(folder, (server.address() as { port: number }).port);
  server.close();
  expect(existsSync(lease)).toBe(true);
  await expect(ensureNode(folder, nodePort(folder))).rejects.toThrow(StoreError);
  expect([existsSync(lease), existsSync(data)]).toEqual([false, true]);
});
describe("a started node accepting writes", () => {
  const handshakeServer = async (): Promise<{ close: () => void; port: number }> => {
    const server = createServer((socket) => socket.once("data", () => socket.end(Buffer.alloc(4))));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return { close: () => server.close(), port: (server.address() as { port: number }).port };
  };

  const probeStore = (port: number): LocalHydraDBStore => {
    const store = buildStore(
      checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "1" }),
    ) as LocalHydraDBStore;
    (store as { port: number }).port = port;
    return store;
  };

  const spyExec = () =>
    vi.spyOn(
      HydraDBStore.prototype as unknown as {
        exec: (query: string, params?: Record<string, unknown> | null) => Promise<unknown>;
      },
      "exec",
    );

  it("polls a started node until it accepts writes", async () => {
    const calls: string[] = [];
    const cause = new Error("write rejected");
    (cause as { code?: string }).code = "Neo.ClientError.Cluster.NotALeader";
    vi.spyOn(HydraDBStore.prototype, "initialize").mockResolvedValue(undefined);
    spyExec().mockImplementation(async (query: string) => {
      calls.push(query);
      if (calls.length === 1) {
        throw new StoreError("could not connect to bolt://127.0.0.1:1: No write service available for pool 0", {
          code: "store_unreachable",
        });
      }
      if (calls.length === 2) {
        throw new StoreError("HydraDB query failed: write rejected", { cause, code: "query_failed" });
      }
      return { rows: [] };
    });
    const server = await handshakeServer();
    const store = probeStore(server.port);
    await store.initialize();
    server.close();
    expect(calls.length).toBe(3);
    expect(calls.every((query) => query.includes("MERGE") && query.includes("_SgInit"))).toBe(true);
    await store.close();
  });

  it("fails with store_not_started when a started node never accepts writes", async () => {
    vi.spyOn(HydraDBStore.prototype, "initialize").mockResolvedValue(undefined);
    spyExec().mockRejectedValue(
      new StoreError("could not connect to bolt://127.0.0.1:1: No write service available for pool 0", {
        code: "store_unreachable",
      }),
    );
    const now = vi.spyOn(Date, "now");
    const t0 = Date.now();
    let tick = 0;
    now.mockImplementation(() => t0 + [0, 30_000, 61_000, 61_000, 61_000][Math.min(tick++, 4)]);
    const server = await handshakeServer();
    const store = probeStore(server.port);
    const raised = await store.initialize().catch((exc: unknown) => exc);
    server.close();
    expect([(raised as StoreError).code, (raised as StoreError).field]).toEqual(["store_not_started", "store"]);
    expect((raised as StoreError).message).toBe(
      `the HydraDB node for this project at bolt://127.0.0.1:${server.port} did not accept writes within 60 ` +
        `seconds; see ${pyRepr(join(store.folder, "node.log"))}`,
    );
    await store.close();
  });

  it("fails at once on a real error and on a rejected token without probing writes", async () => {
    const calls: string[] = [];
    vi.spyOn(HydraDBStore.prototype, "initialize").mockResolvedValue(undefined);
    spyExec().mockImplementation(async (query: string) => {
      calls.push(query);
      throw new StoreError("HydraDB query failed: syntax error", { code: "query_failed" });
    });
    const server = await handshakeServer();
    let store = probeStore(server.port);
    let raised = await store.initialize().catch((exc: unknown) => exc);
    expect([(raised as StoreError).code, calls.length]).toEqual(["query_failed", 1]);
    await store.close();

    vi.spyOn(HydraDBStore.prototype, "initialize").mockRejectedValue(
      new StoreError("authentication failed", { code: "store_auth_failed" }),
    );
    calls.length = 0;
    store = probeStore(server.port);
    raised = await store.initialize().catch((exc: unknown) => exc);
    server.close();
    expect([(raised as StoreError).code, (raised as StoreError).field, calls.length]).toEqual([
      "store_not_started",
      "store",
      0,
    ]);
    expect((raised as StoreError).message).toContain("rejected this project's token");
    await store.close();
  });

  it.skipIf(process.platform === "win32")("gives a slow launch its own listen and write budget", async () => {
    let ready = false;
    let offset = 0;
    const real = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => real + offset);
    const control = createServer((socket) => {
      offset += 70_000;
      ready = true;
      socket.end();
    });
    const server = createServer((socket) => {
      if (!ready) socket.end();
      else socket.once("data", () => socket.end(Buffer.alloc(4)));
    });
    await Promise.all([
      new Promise<void>((done) => control.listen(0, "127.0.0.1", done)),
      new Promise<void>((done) => server.listen(0, "127.0.0.1", done)),
    ]);
    const controlPort = (control.address() as { port: number }).port;
    writeFileSync(
      join(bin, "docker"),
      `#!/bin/sh\nexec "${process.execPath}" -e "require('node:net').connect(${controlPort}, '127.0.0.1')"\n`,
    );
    chmodSync(join(bin, "docker"), 0o755);
    vi.spyOn(HydraDBStore.prototype, "initialize").mockResolvedValue(undefined);
    const calls: string[] = [];
    spyExec().mockImplementation(async (query: string) => {
      calls.push(query);
      if (calls.length === 1) {
        throw new StoreError("could not connect to bolt://127.0.0.1:1: No write service available for pool 0", {
          code: "store_unreachable",
        });
      }
      return { rows: [] };
    });
    const store = probeStore((server.address() as { port: number }).port);
    try {
      await store.initialize();
      expect(calls).toHaveLength(2);
      expect(calls.every((query) => query.includes("MERGE") && query.includes("_SgInit"))).toBe(true);
    } finally {
      control.close();
      server.close();
      now.mockRestore();
      await store.close();
    }
  });
});
