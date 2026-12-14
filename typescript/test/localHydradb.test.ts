import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildGraph } from "../src/client.js";
import { StoreError } from "../src/index.js";
import {
  buildStore,
  checkSettings,
  DEFAULT_SETTINGS,
  defaultStorePath,
  resolvedKind,
  storeKind,
} from "../src/runtime.js";
import { HydraDBStore } from "../src/stores/hydradb.js";
import { ensureNode, freePort, LocalHydraDBStore, nodePort, nodeToken, writeNode } from "../src/stores/localHydradb.js";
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
let app = "";

beforeEach(() => {
  const home = tempDir("selfgraph-local-");
  app = join(home, "app");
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
  expect([store instanceof LocalHydraDBStore, store.folder, store.start]).toEqual([true, folder, false]);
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
  const graph = buildGraph({ ...DEFAULT_SETTINGS, store: "hydradb" });
  const report = await graph.readiness();
  expect([report.ready, report.reachable, report.store]).toEqual([false, false, "LocalHydraDBStore"]);
  expect(report.error).toBe(
    `no HydraDB node is running for this project at bolt://127.0.0.1:${port}; start it with: ` +
      `${startCommand(folder, port)}, or pass the start_local option (or SELFGRAPH_START_LOCAL) to let SelfGraph ` +
      "start it with graph-node or docker",
  );
  const raised = await graph.initialize().catch((exc: unknown) => exc);
  expect(raised).toBeInstanceOf(StoreError);
  expect([(raised as StoreError).code, (raised as StoreError).field]).toEqual(["store_not_started", "store"]);
  await graph.close();
  const starting = buildGraph({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "1" });
  expect((await starting.readiness()).error).toBe(
    `no HydraDB node is running for this project at bolt://127.0.0.1:${port}, and neither graph-node nor docker ` +
      `is on PATH to start one; start it with: ${startCommand(folder, port)}`,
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

const DIST = join(import.meta.dirname, "../dist/index.js");

const RACER =
  `const { buildGraph, DEFAULT_SETTINGS } = await import(${JSON.stringify(DIST)});\n` +
  'const { existsSync, writeFileSync } = await import("node:fs");\n' +
  "const [gate] = process.argv.slice(1);\n" +
  'writeFileSync(gate + "/" + process.pid, "");\n' +
  'while (!existsSync(gate + "/go")) await new Promise((done) => setTimeout(done, 1));\n' +
  'const graph = buildGraph({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "1" });\n' +
  "await graph.readiness();\n" +
  "await graph.close();\n";

const PORT_READER =
  'const { readFileSync } = await import("node:fs");\n' +
  'console.log(JSON.parse(readFileSync(process.argv[1] + "/node.json", "utf8")).port);\n';

/**
 * Release count child processes into the node start at the same moment, so all of them race for the lock.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param count (number): the number of processes to race.
 * @return (Promise<ChildProcess[]>): the running children.
 */
async function race(folder: string, count: number): Promise<ChildProcess[]> {
  const gate = join(folder, "gate");
  mkdirSync(gate);
  const children = Array.from({ length: count }, () =>
    spawn(process.execPath, ["--input-type=module", "-e", RACER, gate], {
      cwd: app,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  const deadline = Date.now() + 60_000;
  while (readdirSync(gate).length < count && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 1));
  }
  writeFileSync(join(gate, "go"), "");
  return children;
}

/**
 * Wait for a child to exit and collect what it wrote.
 *
 * @param child (ChildProcess): the child.
 * @return (Promise<[number | null, string, string]>): its exit code, stdout, and stderr.
 */
function exited(child: ChildProcess): Promise<[number | null, string, string]> {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });
    child.once("close", (code) => resolve([code, out, err]));
  });
}

/**
 * Answer Bolt handshakes on a port, about a delay after the fake docker records its first run.
 *
 * @param port (number): the port to serve.
 * @param tries (string): the file that holds a line per docker run.
 * @param delay (number): the milliseconds between the run and the node listening.
 * @return ({ ready: Promise<void>; stop: () => void }): when it listens, and how to stop it.
 */
function serveNode(port: number, tries: string, delay: number): { ready: Promise<void>; stop: () => void } {
  let server: Server | null = null;
  let stopped = false;
  const ready = (async () => {
    while (!existsSync(tries) && !stopped) await new Promise((done) => setTimeout(done, 20));
    if (stopped) return;
    await new Promise((done) => setTimeout(done, delay));
    server = createServer((socket) => socket.once("data", () => socket.end(Buffer.alloc(4))));
    await new Promise<void>((done) => server!.listen(port, "127.0.0.1", done));
  })();
  return {
    ready,
    stop: () => {
      stopped = true;
      server?.close();
    },
  };
}

/**
 * Install a docker that records each run and exits 125 once the container name is taken.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @return ({ tries: string; launches: string }): the file that holds a line per docker run, and the one per launch.
 */
function fakeDocker(folder: string, port: number): { tries: string; launches: string } {
  const tries = join(folder, "tries");
  const launches = join(folder, "launches");
  vi.stubEnv("SG_TRIES", tries);
  vi.stubEnv("SG_LAUNCHES", launches);
  const conflict =
    `docker: Error response from daemon: Conflict. The container name "/selfgraph-hydradb-${port}" ` +
    'is already in use by container "0f0f".\\n';
  writeFileSync(
    join(bin, "docker"),
    "#!/bin/sh\n" +
      'echo tried >> "$SG_TRIES"\n' +
      'if [ -e "$SG_LAUNCHES" ]; then\n' +
      `  printf '${conflict}' >&2\n` +
      "  exit 125\n" +
      "fi\n" +
      'echo launched >> "$SG_LAUNCHES"\n' +
      "exit 0\n",
  );
  chmodSync(join(bin, "docker"), 0o755);
  return { tries, launches };
}

/**
 * The lines a file holds, empty when it does not exist.
 *
 * @param path (string): the file.
 * @return (string[]): its lines.
 */
function lines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").split(/\s+/).filter(Boolean) : [];
}

it.skipIf(process.platform === "win32")("launches one node when two callers start it at once", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const { tries, launches } = fakeDocker(folder, port);
  const serving = serveNode(port, tries, 1000);
  try {
    await Promise.all([ensureNode(folder, port, true), ensureNode(folder, port, true)]);
  } finally {
    serving.stop();
    await serving.ready;
  }
  expect([lines(tries), lines(launches)]).toEqual([["tried"], ["launched"]]);
  expect(existsSync(join(folder, "node.lock"))).toBe(false);
});

it.skipIf(process.platform === "win32" || !existsSync(DIST))(
  "launches one node when several processes start it at once",
  async () => {
    const folder = defaultStorePath("hydradb");
    const port = nodePort(folder);
    nodeToken(folder);
    const { tries, launches } = fakeDocker(folder, port);
    const serving = serveNode(port, tries, 500);
    const children = await race(folder, 4);
    try {
      expect(await Promise.all(children.map(exited))).toEqual([
        [0, "", ""],
        [0, "", ""],
        [0, "", ""],
        [0, "", ""],
      ]);
    } finally {
      serving.stop();
      await serving.ready;
    }
    expect([lines(tries), lines(launches)]).toEqual([["tried"], ["launched"]]);
    expect(existsSync(join(folder, "node.lock"))).toBe(false);
  },
);

it.skipIf(process.platform === "win32")("waits for the node when docker reports the name in use", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const { tries, launches } = fakeDocker(folder, port);
  writeFileSync(launches, "launched\n");
  const serving = serveNode(port, tries, 1000);
  try {
    await ensureNode(folder, port, true);
  } finally {
    serving.stop();
    await serving.ready;
  }
  expect([lines(tries), lines(launches)]).toEqual([["tried"], ["launched"]]);
  expect(JSON.parse(readFileSync(join(folder, "node.json"), "utf8"))).toMatchObject({
    container: `selfgraph-hydradb-${port}`,
  });
});

it("waits for the lock another process holds", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const lock = join(folder, "node.lock");
  const held = `{"pid":${process.pid},"at":${Math.floor(Date.now() / 1000)}}`;
  writeFileSync(lock, held);
  let settled = false;
  const started = ensureNode(folder, port, true).then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await new Promise((done) => setTimeout(done, 1000));
  expect([settled, readFileSync(lock, "utf8")]).toEqual([false, held]);
  unlinkSync(lock);
  await started;
  const raised = await ensureNode(folder, port, true).catch((exc: unknown) => exc);
  expect((raised as StoreError).message).toContain("neither graph-node nor docker is on PATH");
});

it.skipIf(process.platform === "win32")("takes over a lock that cannot be parsed only once it is old", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const { tries } = fakeDocker(folder, port);
  const lock = join(folder, "node.lock");
  writeFileSync(lock, "");
  const started = ensureNode(folder, port, true);
  await new Promise((done) => setTimeout(done, 1000));
  expect(lines(tries)).toEqual([]);
  unlinkSync(lock);
  const serving = serveNode(port, tries, 0);
  await started;
  serving.stop();
  await serving.ready;
  expect(lines(tries)).toEqual(["tried"]);
});

it("takes over a lock past its age limit", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const lock = join(folder, "node.lock");
  writeFileSync(lock, `{"pid":${process.pid},"at":${Math.floor(Date.now() / 1000) - 71}}`);
  const raised = await ensureNode(folder, port, true).catch((exc: unknown) => exc);
  expect((raised as StoreError).message).toContain("neither graph-node nor docker is on PATH");
  expect(existsSync(lock)).toBe(false);
});

it.skipIf(process.platform === "win32")("takes over a lock whose pid is dead", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const dead = spawnSync(process.execPath, ["-e", ""]);
  if (typeof dead.pid !== "number") throw new Error("the dead process has no pid");
  const lock = join(folder, "node.lock");
  writeFileSync(lock, `{"pid":${dead.pid},"at":${Math.floor(Date.now() / 1000)}}`);
  const raised = await ensureNode(folder, port, true).catch((exc: unknown) => exc);
  expect((raised as StoreError).message).toContain("neither graph-node nor docker is on PATH");
  expect(existsSync(lock)).toBe(false);
});

it("skips a port a non-Bolt service holds when it moves a project", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const foreign = createServer((socket) => socket.once("data", () => socket.end(Buffer.alloc(4))));
  await new Promise<void>((done) => foreign.listen(port, "127.0.0.1", done));
  const held = createServer();
  await new Promise<void>((done) => held.listen(port + 1, "127.0.0.1", done));
  try {
    expect(await freePort(folder, port)).toBe(port + 2);
    expect(JSON.parse(readFileSync(join(folder, "node.json"), "utf8")).port).toBe(port + 2);
  } finally {
    foreign.close();
    held.close();
  }
});

it.skipIf(process.platform === "win32")("starts on the next free port when another node holds its port", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const { tries, launches } = fakeDocker(folder, port);
  const foreign = createServer((socket) => socket.once("data", () => socket.end(Buffer.alloc(4))));
  await new Promise<void>((done) => foreign.listen(port, "127.0.0.1", done));
  const held = createServer();
  await new Promise<void>((done) => held.listen(port + 1, "127.0.0.1", done));
  const serving = serveNode(port + 2, tries, 0);
  let rejections = 0;
  vi.spyOn(HydraDBStore.prototype, "initialize").mockImplementation(() => {
    rejections += 1;
    return rejections === 1
      ? Promise.reject(new StoreError("authentication failed", { code: "store_auth_failed" }))
      : Promise.resolve();
  });
  const store = buildStore(
    checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "1" }),
  ) as LocalHydraDBStore;
  try {
    await store.initialize();
    expect(store.port).toBe(port + 2);
    expect(JSON.parse(readFileSync(join(folder, "node.json"), "utf8"))).toEqual({
      port: port + 2,
      pid: null,
      container: `selfgraph-hydradb-${port + 2}`,
      started_at: expect.any(Number),
    });
    if (existsSync(DIST)) {
      const fresh = exited(
        spawn(process.execPath, ["--input-type=module", "-e", PORT_READER, folder], {
          cwd: app,
          env: { ...process.env },
          stdio: ["ignore", "pipe", "pipe"],
        }),
      );
      expect(await fresh).toEqual([0, `${port + 2}\n`, ""]);
    }
  } finally {
    serving.stop();
    await serving.ready;
    foreign.close();
    held.close();
    await store.close();
  }
  expect([lines(tries), lines(launches)]).toEqual([["tried"], ["launched"]]);
});

it.skipIf(process.platform === "win32")("records the container in node.json without the token", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  const token = nodeToken(folder);
  const { tries } = fakeDocker(folder, port);
  const serving = serveNode(port, tries, 0);
  try {
    await ensureNode(folder, port, true);
  } finally {
    serving.stop();
    await serving.ready;
  }
  const written = readFileSync(join(folder, "node.json"), "utf8");
  expect(written).toMatch(
    new RegExp(`^\\{"port":${port},"pid":null,"container":"selfgraph-hydradb-${port}","started_at":\\d+\\}$`),
  );
  expect(written).not.toContain(token);
});

it.skipIf(process.platform === "win32")("records the graph-node pid in node.json without the token", async () => {
  writeFileSync(join(bin, "graph-node"), FAKE_NODE);
  chmodSync(join(bin, "graph-node"), 0o755);
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  const token = nodeToken(folder);
  await ensureNode(folder, port, true);
  const written = readFileSync(join(folder, "node.json"), "utf8");
  expect(written).toMatch(new RegExp(`^\\{"port":${port},"pid":\\d+,"container":null,"started_at":\\d+\\}$`));
  expect(written).not.toContain(token);
  expect(existsSync(join(folder, "node.lock"))).toBe(false);
});

it("names the started node in the error for a node that rejects the token", async () => {
  vi.spyOn(HydraDBStore.prototype, "initialize").mockRejectedValue(
    new StoreError("authentication failed", { code: "store_auth_failed" }),
  );
  const server = createServer((socket) => socket.once("data", () => socket.end(Buffer.alloc(4))));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  const store = buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb" })) as LocalHydraDBStore;
  store.port = port;
  writeNode(store.folder, port, 4242);
  const raised = await store.initialize().catch((exc: unknown) => exc);
  expect((raised as StoreError).message).toBe(
    `the node at bolt://127.0.0.1:${port} rejected this project's token, so another project's HydraDB node or ` +
      `another Bolt service holds port ${port}; stop it (a node SelfGraph started for this project is the ` +
      `graph-node process with pid 4242), then start this project's node with: ${startCommand(store.folder, port)}`,
  );
  writeNode(store.folder, port + 1, 4242);
  const again = await store.initialize().catch((exc: unknown) => exc);
  expect((again as StoreError).message).toContain("a node SelfGraph started with docker is the container ");
  server.close();
  await store.close();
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
