import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StoreError } from "../src/index.js";
import { pyRepr } from "../src/internal/py.js";
import { buildStore, checkSettings, DEFAULT_SETTINGS, defaultStorePath } from "../src/runtime.js";
import { HydraDBStore } from "../src/stores/hydradb.js";
import {
  DOCKER_LIMITS,
  ensureNode,
  freePort,
  LOCK_LIMITS,
  LocalHydraDBStore,
  nodeCert,
  nodePort,
  nodeToken,
  nodeVolume,
  startLine,
  writeNode,
} from "../src/stores/localHydradb.js";
import { tempDir } from "./helpers.js";

const FAKE_NODE = `#!${process.execPath}
const { writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const [host, port] = process.env.GRAPH_BOLT_ADDR.split(":");
const seen = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => ["GRAPH_", "LOCAL_", "CLOUD_", "RUST_MIN"].some((p) => k.startsWith(p))),
);
writeFileSync(join(dirname(process.env.LOCAL_PATH), "env.json"), JSON.stringify(seen));
const { readFileSync } = require("node:fs");
const tls = { key: readFileSync(process.env.GRAPH_TLS_PRIVATE_KEY), cert: readFileSync(process.env.GRAPH_TLS_CERTIFICATE) };
const server = require("node:tls").createServer(tls, (socket) => {
  socket.once("data", () => socket.end(Buffer.alloc(4), () => server.close()));
});
server.listen(Number(port), host);
setTimeout(() => process.exit(0), 30000).unref();
`;
const openssl =
  (process.env.PATH ?? "")
    .split(delimiter)
    .map((dir) => join(dir, process.platform === "win32" ? "openssl.exe" : "openssl"))
    .find((path) => existsSync(path)) ?? null;
let bin = "";
let app = "";

/**
 * Make the project's node certificate with openssl, as the node's container does.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (string): the folder.
 */
function projectCert(folder: string): string {
  nodeToken(folder);
  mkdirSync(join(folder, "tls"), { recursive: true });
  const subject = ["-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"];
  const files = ["-keyout", join(folder, "tls", "node.key"), "-out", nodeCert(folder)];
  spawnSync(openssl!, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", ...subject, ...files]);
  return folder;
}

/**
 * A server on a free port that answers every Bolt handshake, over TLS with the project's key when folder is set,
 * else in plain Bolt with a version and a SUCCESS.
 *
 * @param folder (string | null): the project's HydraDB folder whose certificate and key it presents, or null.
 * @param port (number): the port to listen on, or 0 for a free one.
 * @return (Promise<{ server: Server; port: number; seen: Buffer[] }>): the server, its port, and the first bytes
 *   each client sent.
 */
async function boltServer(
  folder: string | null = null,
  port = 0,
): Promise<{ server: Server; port: number; seen: Buffer[] }> {
  const seen: Buffer[] = [];
  const answer = (reply: Buffer) => (socket: import("node:net").Socket) =>
    socket.once("data", (chunk: Buffer) => {
      seen.push(chunk);
      socket.write(reply);
    });
  const server =
    folder === null
      ? createServer(answer(Buffer.from("000004050003b170a00000", "hex")))
      : createTlsServer(
          { key: readFileSync(join(folder, "tls", "node.key")), cert: readFileSync(nodeCert(folder)) },
          answer(Buffer.alloc(4)),
        );
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  return { server, port: (server.address() as { port: number }).port, seen };
}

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
    "-e CLOUD_PROVIDER=local -e GRAPH_NODE_LOG=warn -e RUST_MIN_STACK=33554432 " +
    "-e GRAPH_GRACEFUL_SHUTDOWN_MS=5000 -e GRAPH_WAL_FLUSH_INTERVAL_MS=1 -e LOCAL_PATH=/data/store -e GRAPH_DATA_CACHE_DIR=/data/cache -e GRAPH_AUTH_TOKEN_FILE=/data/auth-token " +
    "-e GRAPH_TLS_CERTIFICATE=/data/tls/node.crt -e GRAPH_TLS_PRIVATE_KEY=/data/tls/node.key " +
    "--entrypoint sh ghcr.io/hydra-db/hydradb:0.6.0 -c '[ -s /data/tls/node.crt ] || { t=$(mktemp -d " +
    "/data/tls.XXXXXX) && openssl req -x509 -newkey rsa:2048 -nodes -days 36500 -subj /CN=127.0.0.1 -addext " +
    "subjectAltName=IP:127.0.0.1 -keyout $t/node.key -out $t/node.crt 2>/dev/null && mv -T $t /data/tls || " +
    "rm -rf $t; }; exec graph-node'"
  );
}

it.skipIf(process.platform === "win32" || !openssl)(
  "keeps the TLS key private when openssl writes it world-readable",
  async () => {
    writeFileSync(
      join(bin, "openssl"),
      `#!/bin/sh\n"${openssl}" "$@" || exit $?\nwhile [ $# -gt 0 ]; do [ "$1" = -keyout ] && /bin/chmod 644 "$2"; shift; done\n`,
    );
    chmodSync(join(bin, "openssl"), 0o755);
    writeFileSync(join(bin, "graph-node"), FAKE_NODE);
    chmodSync(join(bin, "graph-node"), 0o755);
    const folder = defaultStorePath("hydradb");
    nodeToken(folder);
    await ensureNode(folder, nodePort(folder), true);
    expect(statSync(join(folder, "tls", "node.key")).mode & 0o777).toBe(0o600);
  },
);

it.skipIf(!openssl)("reports a node that rejects the project's token as store_not_started", async () => {
  vi.spyOn(HydraDBStore.prototype, "initialize").mockRejectedValue(
    new StoreError("authentication failed", { code: "store_auth_failed" }),
  );
  const store = buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb" })) as LocalHydraDBStore;
  const { server, port } = await boltServer(projectCert(store.folder));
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

/**
 * Answer Bolt handshakes over TLS with the project's key on a port, about a delay after the fake docker records its
 * first run.
 *
 * @param port (number): the port to serve.
 * @param tries (string): the file that holds a line per docker run, in the project's HydraDB folder.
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
    server = (await boltServer(dirname(tries), port)).server;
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
 * Install a docker that records each run, exits 125 once the container name is taken, and reports it running.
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
      '[ "$1" = image ] && exit 0\n' +
      '[ "$1" = container ] && echo true && exit 0\n' +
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

it.skipIf(process.platform === "win32" || !openssl)("launches one node when two callers start it at once", async () => {
  const folder = projectCert(defaultStorePath("hydradb"));
  const port = nodePort(folder);
  const { tries, launches } = fakeDocker(folder, port);
  const serving = serveNode(port, tries, 1000);
  try {
    const results = await Promise.all([ensureNode(folder, port, true), ensureNode(folder, port, true)]);
    expect(results.sort()).toEqual([
      [false, port],
      [true, port],
    ]);
  } finally {
    serving.stop();
    await serving.ready;
  }
  expect([lines(tries), lines(launches)]).toEqual([["tried"], ["launched"]]);
  expect(existsSync(join(folder, "node.lock"))).toBe(false);
});

it("takes over a lock past its age limit", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const lock = join(folder, "node.lock");
  writeFileSync(lock, `{"pid":${process.pid},"at":${Math.floor(Date.now() / 1000)}}`);
  const old = new Date(Date.now() - (LOCK_LIMITS.stale + 1) * 1000);
  utimesSync(lock, old, old);
  const raised = await ensureNode(folder, port, true).catch((exc: unknown) => exc);
  expect((raised as StoreError).message).toContain("neither graph-node nor docker is on PATH");
  expect(existsSync(lock)).toBe(false);
});

it.skipIf(process.platform === "win32")("keeps a held lock fresh while its holder starts the node", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const tries = join(folder, "tries");
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh\n[ "$1" = image ] && exit 0\necho tried >> "${tries}"\n"${process.execPath}" -e "setTimeout(() => {}, 2000)"\nexit 1\n`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  const limits = { ...LOCK_LIMITS };
  Object.assign(LOCK_LIMITS, { stale: 1, refresh: 0.2 });
  try {
    const first = ensureNode(folder, port, true).catch((exc: unknown) => exc);
    await new Promise((done) => setTimeout(done, 1500));
    const second = ensureNode(folder, port, true).catch((exc: unknown) => exc);
    await new Promise((done) => setTimeout(done, 300));
    expect(lines(tries)).toEqual(["tried"]);
    for (const raised of await Promise.all([first, second])) {
      expect((raised as StoreError).message).toContain("docker could not start");
    }
  } finally {
    Object.assign(LOCK_LIMITS, limits);
  }
  expect(existsSync(join(folder, "node.lock"))).toBe(false);
});

it("takes over a lock that is not UTF-8 only once it is old", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const lock = join(folder, "node.lock");
  writeFileSync(lock, Buffer.from([0xff, 0xfe]));
  const started = ensureNode(folder, port, true).catch((exc: unknown) => exc);
  await new Promise((done) => setTimeout(done, 1000));
  expect(readFileSync(lock)).toEqual(Buffer.from([0xff, 0xfe]));
  const old = new Date(Date.now() - (LOCK_LIMITS.stale + 1) * 1000);
  utimesSync(lock, old, old);
  expect(((await started) as StoreError).message).toContain("neither graph-node nor docker is on PATH");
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

it.skipIf(process.platform === "win32")("fails at once when the node's container exits at start", async () => {
  writeFileSync(
    join(bin, "docker"),
    '#!/bin/sh\n[ "$1" = run ] && echo 3f2a9c1d0e7b\n[ "$1" = container ] && exit 1\nexit 0\n',
  );
  chmodSync(join(bin, "docker"), 0o755);
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const raised = (await ensureNode(folder, port, true).catch((exc: unknown) => exc)) as StoreError;
  expect([raised.code, raised.field, raised.message]).toEqual([
    "store_not_started",
    "store",
    `the docker container selfgraph-hydradb-${port} exited before the HydraDB node for this project listened at ` +
      `bolt://127.0.0.1:${port}, and docker removed it with its output; run it in the foreground to see why: ` +
      startCommand(folder, port).replace(" -d ", " "),
  ]);
});

it.skipIf(process.platform === "win32" || !openssl)("fails at once when graph-node exits at start", async () => {
  symlinkSync(openssl!, join(bin, "openssl"));
  writeFileSync(join(bin, "graph-node"), "#!/bin/sh\necho 'graph-node: cannot open the store' >&2\nexit 3\n");
  chmodSync(join(bin, "graph-node"), 0o755);
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  const log = join(folder, "node.log");
  nodeToken(folder);
  const raised = (await ensureNode(folder, port, true).catch((exc: unknown) => exc)) as StoreError;
  expect([raised.code, raised.message]).toEqual([
    "store_not_started",
    `graph-node exited with status 3 before the HydraDB node for this project listened at ` +
      `bolt://127.0.0.1:${port}; see ${pyRepr(log)}`,
  ]);
  expect(readFileSync(log, "utf8")).toContain("cannot open the store");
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

it.skipIf(process.platform === "win32")("keeps the store in a Docker volume from start_local volume on", async () => {
  const calls = join(bin, "calls");
  for (const name of ["docker", "graph-node", "openssl"]) {
    writeFileSync(
      join(bin, name),
      `#!/bin/sh\nprintf "%s\\n" "${name} $*" >> ${calls}\n[ "$2" = -d ] && exit 1\nexit 0\n`,
    );
    chmodSync(join(bin, name), 0o755);
  }
  const note = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    const folder = defaultStorePath("hydradb");
    const settings = checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "volume" });
    expect(settings.start_local).toBe("volume");
    expect((buildStore(settings) as LocalHydraDBStore).start).toBe(true);
    const [port, volume] = [nodePort(folder), nodeVolume(folder)];
    await expect(ensureNode(folder, port, true)).rejects.toThrow("docker could not start");
    const [inspect, prepare, start] = readFileSync(calls, "utf8").split("\n").filter(Boolean);
    const owner = process.getuid && process.getgid ? `${process.getuid()}:${process.getgid()}` : "10001:10001";
    expect(inspect).toMatch(/^docker image inspect/);
    expect(prepare).toMatch(
      new RegExp(`^docker run --rm --user 0:0 --mount type=volume,src=${volume},dst=/vol --entrypoint sh`),
    );
    expect(
      prepare!.endsWith(
        'mkdir -p /vol/store /vol/cache && chown "$0" /vol/store /vol/cache && rm -f ' +
          `/vol/store/graph/data/namespaces/*/graphs/*/_writer_leases/*/* ${owner}`,
      ),
    ).toBe(true);
    expect(start).toContain(`--mount type=bind,"src=${folder}",dst=/data --mount type=volume,src=${volume},dst=/vol`);
    expect(start).toContain("-e LOCAL_PATH=/vol/store -e GRAPH_DATA_CACHE_DIR=/vol/cache");
    buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "1" }));
    expect(startLine(folder, port)).toContain(`type=volume,src=${volume},dst=/vol`);
  } finally {
    note.mockRestore();
  }
});

it.skipIf(!openssl)("drops the write leases a killed node left when no node answers, and keeps its data", async () => {
  const folder = projectCert(defaultStorePath("hydradb"));
  const graph = join(folder, "store", "graph", "data", "namespaces", "default", "graphs", "default");
  const lease = join(graph, "_writer_leases", "v2", "cell-0");
  const data = join(graph, "cell-0", "wal", "1.sst");
  for (const path of [lease, data]) {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "graph-node-0\nactive\n");
  }
  const { server, port } = await boltServer(folder);
  await ensureNode(folder, port);
  server.close();
  expect(existsSync(lease)).toBe(true);
  await expect(ensureNode(folder, nodePort(folder))).rejects.toThrow(StoreError);
  expect([existsSync(lease), existsSync(data)]).toEqual([false, true]);
});

describe.skipIf(!openssl)("a started node accepting writes", () => {
  const handshakeServer = async (): Promise<{ close: () => void; port: number }> => {
    const { server, port } = await boltServer(projectCert(defaultStorePath("hydradb")));
    return { close: () => server.close(), port };
  };

  const probeStore = (port: number): LocalHydraDBStore => {
    const store = buildStore(
      checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "1" }),
    ) as LocalHydraDBStore;
    (store as { port: number }).port = port;
    return store;
  };

  it("waits for a local write lease before applying a write", async () => {
    const store = probeStore(1);
    const internal = store as unknown as {
      lease: () => Promise<{ fence: number; holder: string } | null>;
      setLease: () => Promise<boolean>;
      freeLease: () => Promise<void>;
    };
    const lease = vi
      .spyOn(internal, "lease")
      .mockRejectedValueOnce(new StoreError("No write service available for pool 0", { code: "store_unreachable" }))
      .mockResolvedValue(null);
    vi.spyOn(internal, "setLease").mockResolvedValue(true);
    vi.spyOn(internal, "freeLease").mockResolvedValue();
    const writes: string[] = [];
    await store.holdWriters(async () => {
      writes.push("applied");
    });
    expect([lease.mock.calls.length, writes]).toEqual([2, ["applied"]]);
    await store.close();
  });

  it("waits only the contention deadline when a live writer holds the local lease", async () => {
    const store = probeStore(1);
    const internal = store as unknown as { lease: () => Promise<{ fence: number; holder: string } | null> };
    let clock = 0;
    let fence = 0;
    vi.spyOn(performance, "now").mockImplementation(() => (clock += 1_000));
    vi.spyOn(internal, "lease").mockImplementation(async () => ({ fence: ++fence, holder: "other" }));
    const raised = await store.holdWriters(async () => undefined).catch((exc: unknown) => exc);
    vi.restoreAllMocks();
    expect([(raised as StoreError).code, clock < 10_000]).toEqual(["write_conflict", true]);
    await store.close();
  });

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

  it("names the leftover write lease when a node fails every write with an internal error", async () => {
    const calls: string[] = [];
    vi.spyOn(HydraDBStore.prototype, "initialize").mockResolvedValue(undefined);
    spyExec().mockImplementation(async (query: string) => {
      calls.push(query);
      throw new StoreError(
        "HydraDB query failed: {neo4j_code: Neo.DatabaseError.General.UnknownError} " +
          "{message: internal query execution error}",
        { code: "query_failed" },
      );
    });
    const server = await handshakeServer();
    const store = probeStore(server.port);
    const raised = await store.initialize().catch((exc: unknown) => exc);
    const port = server.port;
    expect([(raised as StoreError).code, (raised as StoreError).field, calls.length]).toEqual([
      "store_not_started",
      "store",
      1,
    ]);
    expect((raised as StoreError).message).toBe(
      `the HydraDB node for this project at bolt://127.0.0.1:${port} answers but fails every write with an ` +
        `internal error; ${pyRepr(join(store.folder, "node.log"))} names the cause, most often a write lease that ` +
        "a node stopped without a clean shutdown left in " +
        `${pyRepr(join(store.folder, "store"))}; for that, stop the node (a node SelfGraph started with docker ` +
        `stops with: docker stop selfgraph-hydradb-${port}), and SelfGraph deletes the lease and starts it again ` +
        "on the next call",
    );
    await store.close();
    writeFileSync(join(store.folder, "volume"), `${nodeVolume(store.folder)}\n`);
    const volume = probeStore(port);
    const leased = await volume.initialize().catch((exc: unknown) => exc);
    expect((leased as StoreError).message).toContain(
      `shutdown left in the Docker volume ${nodeVolume(store.folder)}; for that`,
    );
    await volume.close();

    vi.spyOn(HydraDBStore.prototype, "initialize").mockRejectedValue(
      new StoreError("HydraDB query failed: {message: internal query execution error}", { code: "query_failed" }),
    );
    const reading = probeStore(port);
    const failed = await reading.initialize().catch((exc: unknown) => exc);
    expect((failed as StoreError).code).toBe("query_failed");
    await reading.close();
    server.close();
  });
});

/**
 * A server bound to a port on 127.0.0.1 that accepts no connection.
 *
 * @param port (number): the port.
 * @return (Promise<Server>): the server.
 */
async function hold(port: number): Promise<Server> {
  const held = createServer();
  held.maxConnections = 0;
  await new Promise<void>((done) => held.listen(port, "127.0.0.1", done));
  return held;
}

/**
 * Let every store open and accept writes without a real node behind it.
 *
 * @return (void): nothing.
 */
function probeOk(): void {
  vi.spyOn(HydraDBStore.prototype, "initialize").mockResolvedValue(undefined);
  vi.spyOn(
    HydraDBStore.prototype as unknown as { exec: (query: string) => Promise<unknown> },
    "exec",
  ).mockResolvedValue([]);
}

it("skips a port another server holds when it moves a project", async () => {
  const folder = defaultStorePath("hydradb");
  const port = nodePort(folder);
  nodeToken(folder);
  const foreign = (await boltServer(null, port + 1)).server;
  const held = await hold(port + 2);
  try {
    expect(await freePort(folder, port)).toBe(port + 3);
    expect(JSON.parse(readFileSync(join(folder, "node.json"), "utf8")).port).toBe(port + 3);
  } finally {
    foreign.close();
    held.close();
  }
});

it.skipIf(process.platform === "win32" || !openssl)(
  "moves stores of one project opened in turn off a taken port to one node",
  async () => {
    const folder = projectCert(defaultStorePath("hydradb"));
    const port = nodePort(folder);
    const { tries, launches } = fakeDocker(folder, port + 1);
    const foreign = (await boltServer(null, port)).server;
    const serving = serveNode(port + 1, tries, 0);
    probeOk();
    const settings = checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "1" });
    const stores = [buildStore(settings), buildStore(settings)] as LocalHydraDBStore[];
    try {
      for (const store of stores) await store.initialize();
      expect(stores.map((store) => store.port)).toEqual([port + 1, port + 1]);
      expect(JSON.parse(readFileSync(join(folder, "node.json"), "utf8")).port).toBe(port + 1);
    } finally {
      serving.stop();
      await serving.ready;
      foreign.close();
      for (const store of stores) await store.close();
    }
    expect(lines(launches)).toEqual(["launched"]);
  },
);

it.skipIf(!openssl)("names the started node in the error for a node that rejects the token", async () => {
  vi.spyOn(HydraDBStore.prototype, "initialize").mockRejectedValue(
    new StoreError("authentication failed", { code: "store_auth_failed" }),
  );
  const { server, port } = await boltServer(projectCert(defaultStorePath("hydradb")));
  const store = buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb" })) as LocalHydraDBStore;
  store.port = port;
  writeNode(store.folder, port, 4242);
  const raised = await store.initialize().catch((exc: unknown) => exc);
  expect((raised as StoreError).message).toBe(
    `the node at bolt://127.0.0.1:${port} rejected this project's token, so another project's HydraDB node or ` +
      `another Bolt service holds port ${port}; stop it (a node SelfGraph started for this project is the ` +
      `graph-node process with pid 4242), then start this project's node with: ${startCommand(store.folder, port)}`,
  );
  for (const record of [
    `{"port":${port + 1},"pid":4242}`,
    `{"port":${port}.0,"pid":4242}`,
    `{"port":${port},"pid":4242.0}`,
    `{"port":${port},"pid":true}`,
    `{"port":${port},"pid":"4242"}`,
  ]) {
    writeFileSync(join(store.folder, "node.json"), record);
    const again = await store.initialize().catch((exc: unknown) => exc);
    expect([
      record,
      (again as StoreError).message.split("a node SelfGraph started with docker is the container ").length,
    ]).toEqual([record, 2]);
  }
  server.close();
  await store.close();
});

/**
 * The store_not_started message for a server on the project's port that does not prove its certificate.
 *
 * @param port (number): the port.
 * @return (string): the message.
 */
function notThisNode(port: number): string {
  return (
    `a server on bolt://127.0.0.1:${port} did not prove with this project's TLS certificate that it is this ` +
    "project's HydraDB node, so SelfGraph did not send it the project's token; another project's node or another " +
    `service holds port ${port}: stop it (a node SelfGraph started with docker is the container ` +
    `selfgraph-hydradb-${port}), then retry`
  );
}

it.skipIf(!openssl)("never sends a Bolt message to a server without the project's certificate", async () => {
  vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
  const folder = defaultStorePath("hydradb");
  nodeToken(folder);
  const other = projectCert(join(tempDir("selfgraph-other-"), "other.hydradb"));
  for (const [makeCert, serverFolder] of [
    [false, null],
    [true, null],
    [true, other],
  ] as const) {
    if (makeCert) projectCert(folder);
    const { server, port, seen } = await boltServer(serverFolder);
    const raised = await ensureNode(folder, port).catch((exc: unknown) => exc);
    server.close();
    expect([(raised as StoreError).code, (raised as StoreError).field, (raised as StoreError).message]).toEqual([
      "store_not_started",
      "store",
      notThisNode(port),
    ]);
    expect(seen.some((first) => first.subarray(0, 4).toString("hex") === "6060b017")).toBe(false);
  }
});

it.skipIf(!openssl)("speaks Bolt to the local node only over TLS with the project's certificate", async () => {
  const { server, seen } = await boltServer();
  server.close();
  let store: LocalHydraDBStore | null = null;
  for (let trial = 0; store === null; trial++) {
    const folder = join(tempDir("selfgraph-tls-"), `p${trial}.hydradb`);
    const listened = await new Promise<boolean>((done) =>
      server.once("error", () => done(false)).listen(nodePort(folder), "127.0.0.1", () => done(true)),
    );
    if (listened) store = new LocalHydraDBStore(projectCert(folder));
  }
  const raised = await HydraDBStore.prototype.initialize.call(store).catch((exc: unknown) => exc);
  await store.close();
  server.close();
  expect(raised).toBeInstanceOf(StoreError);
  expect(seen.length > 0 && seen.every((first) => first[0] === 0x16)).toBe(true);
});

it.skipIf(!openssl)("relays the node's split handshake reply to the driver in one piece", async () => {
  vi.spyOn(HydraDBStore.prototype, "initialize").mockResolvedValue(undefined);
  const folder = projectCert(defaultStorePath("hydradb"));
  const node = createTlsServer(
    { key: readFileSync(join(folder, "tls", "node.key")), cert: readFileSync(nodeCert(folder)) },
    (socket) => {
      let first = true;
      socket.on("data", () => {
        if (!first) return;
        first = false;
        socket.write(Buffer.from("000001ff", "hex"));
        setTimeout(() => socket.write(Buffer.from("01000805050000", "hex")), 50);
      });
    },
  );
  await new Promise<void>((done) => node.listen(0, "127.0.0.1", done));
  const store = buildStore(
    checkSettings({ ...DEFAULT_SETTINGS, store: "hydradb", start_local: "0" }),
  ) as LocalHydraDBStore;
  (store as { port: number }).port = (node.address() as { port: number }).port;
  await store.initialize();
  const relay = await (store as unknown as { relay: Promise<{ port: number }> }).relay;
  const chunks: string[] = [];
  const socket = connect(relay.port, "127.0.0.1", () => socket.write(Buffer.from("6060b017", "hex")));
  socket.on("data", (chunk) => chunks.push(chunk.toString("hex")));
  await new Promise((done) => setTimeout(done, 300));
  const closed = new Promise<boolean>((done) => socket.once("close", () => done(true)));
  await store.close();
  node.close();
  expect([chunks, await closed]).toEqual([["000001ff01000805050000"], true]);
});
