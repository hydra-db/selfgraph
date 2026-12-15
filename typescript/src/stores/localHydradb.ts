import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { connect } from "node:net";
import { delimiter, join } from "node:path";
import { STORE_SQLITE_HINT, StoreError, settingHint, TransientError } from "../errors.js";
import { pyRepr, pySplit, pyStrip, shellQuote } from "../internal/py.js";
import { HydraDBStore } from "./hydradb.js";

export const IMAGE = "ghcr.io/hydra-db/hydradb:0.5.0";
const START_SECONDS = 60;
/** The time limits, in seconds, of docker pull and of every other docker command; tests shorten them. */
export const DOCKER_LIMITS = { pull: 600, other: 120 };
const POLL_MS = 250;
const NOT_WRITABLE_MARKERS = [
  "notaleader",
  "forbiddenonreadonlydatabase",
  "no write service available",
  "databaseunavailable",
];
const HANDSHAKE = Buffer.from("6060b01700000405000000040000000000000000", "hex");
const NODE_ENV = {
  CLOUD_PROVIDER: "local",
  GRAPH_ALLOW_PLAINTEXT: "true",
  GRAPH_NODE_LOG: "warn",
  RUST_MIN_STACK: "33554432",
};

/**
 * The Bolt port of a project's local HydraDB node, derived from its folder so both SDKs find the same node.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (number): a port from 21000 to 29999.
 */
export function nodePort(folder: string): number {
  return 21000 + (Number.parseInt(createHash("sha256").update(folder).digest("hex").slice(0, 8), 16) % 9000);
}

/**
 * Read the project's node token, first creating the folder, its store and cache directories, and the token.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (string): the token the node checks.
 */
export function nodeToken(folder: string): string {
  for (const sub of ["store", "cache"]) mkdirSync(join(folder, sub), { recursive: true, mode: 0o700 });
  const path = join(folder, "auth-token");
  if (!existsSync(path)) {
    const draft = `${path}.${randomBytes(8).toString("hex")}`;
    writeFileSync(draft, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600, flag: "wx" });
    try {
      linkSync(draft, path);
    } catch (exc) {
      if ((exc as NodeJS.ErrnoException).code !== "EEXIST") throw exc;
    }
    unlinkSync(draft);
  }
  return pyStrip(readFileSync(path, "utf8"));
}

/**
 * The Docker command that starts the project's node with its data and token in the project's folder.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @return (string[]): the command and its arguments.
 */
export function startCommand(folder: string, port: number): string[] {
  const user = process.getuid && process.getgid ? ["--user", `${process.getuid()}:${process.getgid()}`] : [];
  const env = {
    ...NODE_ENV,
    LOCAL_PATH: "/data/store",
    GRAPH_DATA_CACHE_DIR: "/data/cache",
    GRAPH_AUTH_TOKEN_FILE: "/data/auth-token",
  };
  const flags = Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  const mount = `type=bind,"src=${folder.replaceAll('"', '""')}",dst=/data`;
  const ports = ["-p", `127.0.0.1:${port}:7687`, "--mount", mount];
  return ["docker", "run", "-d", "--rm", "--name", `selfgraph-hydradb-${port}`, ...user, ...ports, ...flags, IMAGE];
}

/**
 * The Docker command that starts the project's node, quoted for a POSIX shell.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @return (string): the command line.
 */
export function startLine(folder: string, port: number): string {
  return startCommand(folder, port).map(shellQuote).join(" ");
}

/**
 * Whether a Bolt server answers a handshake on the port, which a container's port proxy alone does not.
 *
 * @param port (number): the port on 127.0.0.1.
 * @return (Promise<boolean>): true once the server replies with its Bolt version.
 */
function listening(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host: "127.0.0.1", port, timeout: 1000 });
    let reply = 0;
    const finish = (up: boolean) => {
      socket.destroy();
      done(up);
    };
    socket.once("connect", () => socket.write(HANDSHAKE));
    socket.on("data", (chunk) => {
      reply += chunk.length;
      if (reply >= 4) finish(true);
    });
    socket.once("end", () => finish(false));
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
  });
}

/**
 * The entries of a directory as paths, none when it cannot be read.
 *
 * @param dir (string): the directory.
 * @return (string[]): the paths of its entries.
 */
function children(dir: string): string[] {
  try {
    return readdirSync(dir).map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/**
 * Delete the write leases a node stopped without a clean shutdown left, which a new node cannot take over.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (void): nothing.
 */
function clearLeases(folder: string): void {
  let paths = [join(folder, "store", "graph", "data", "namespaces")];
  for (const step of ["*", "graphs", "*", "_writer_leases", "*", "*"]) {
    paths = paths.flatMap((path) => (step === "*" ? children(path) : [join(path, step)]));
  }
  for (const path of paths) {
    try {
      unlinkSync(path);
    } catch {}
  }
}

/**
 * Find an executable in the non-empty PATH entries only, so an empty entry (a trailing colon) never picks a file
 * from the working folder, such as a cloned repo's own `./docker`.
 *
 * @param name (string): the command, such as docker.
 * @return (string | null): the path of the first executable file with that name, or null when no entry holds one.
 */
function which(name: string): string | null {
  const suffixes = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const suffix of suffixes) {
      const path = join(dir, name + suffix);
      try {
        accessSync(path, constants.X_OK);
        if (statSync(path).isFile()) return path;
      } catch {}
    }
  }
  return null;
}

/**
 * Whether graph-node or docker is on PATH, so the MCP server can start the local node.
 *
 * @return (boolean): true when either is found.
 */
export function canStartNode(): boolean {
  return which("graph-node") !== null || which("docker") !== null;
}

/**
 * Run one docker command with a time limit, its stderr going to the log.
 *
 * @param args (string[]): the command and its arguments.
 * @param out (number | "ignore"): the open log, or "ignore", that takes the command's stdout.
 * @param seconds (number): the time limit.
 * @param address (string): the node's Bolt address, for the message.
 * @param check (boolean): throw StoreError when the command fails.
 * @return (Promise<number>): the exit status; throws StoreError with code store_not_started when the time limit
 * passes, or when check is set and the command fails.
 */
async function runDocker(args: string[], out: number | "ignore", seconds: number, address: string, check = true) {
  const child = spawn(args[0]!, args.slice(1), { stdio: ["ignore", out, "pipe"] });
  const errors: Buffer[] = [];
  child.stderr!.on("data", (chunk: Buffer) => errors.push(chunk));
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    child.kill();
  }, seconds * 1000);
  const status = await new Promise<number>((done) =>
    child.once("close", (code) => done(code ?? 1)).once("error", () => done(1)),
  );
  clearTimeout(timer);
  if (late) {
    throw new StoreError(
      `\`docker ${args[1]}\` did not finish within ${seconds} seconds, so the HydraDB node for this project at ` +
        `bolt://${address} did not start; check that Docker runs and can reach ghcr.io, then retry`,
      { code: "store_not_started", field: "store" },
    );
  }
  const stderr = Buffer.concat(errors);
  if (out !== "ignore") writeSync(out, stderr);
  if (check && status !== 0) {
    const reason = pySplit(stderr.toString("utf8")).join(" ") || `exit status ${status}`;
    throw new StoreError(`docker could not start the HydraDB node for this project at bolt://${address}: ${reason}`, {
      code: "store_not_started",
      field: "store",
    });
  }
  return status;
}

/**
 * Start the project's node in the background with graph-node from PATH, else with Docker.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @param log (string): the file that takes the launcher's output.
 * @return (Promise<boolean>): false when neither graph-node nor docker is on PATH; throws StoreError when docker fails or
 * times out.
 */
async function launch(folder: string, port: number, log: string): Promise<boolean> {
  const address = `127.0.0.1:${port}`;
  const env = {
    ...NODE_ENV,
    LOCAL_PATH: join(folder, "store"),
    GRAPH_DATA_CACHE_DIR: join(folder, "cache"),
    GRAPH_AUTH_TOKEN_FILE: join(folder, "auth-token"),
    GRAPH_BOLT_ADDR: address,
    GRAPH_ADVERTISED_BOLT_ADDR: address,
    GRAPH_HTTP_ADDR: "127.0.0.1:0",
    GRAPH_ADMIN_ADDR: "127.0.0.1:0",
  };
  const node = which("graph-node");
  const docker = which("docker");
  if (node === null && docker === null) return false;
  process.stderr.write(
    `selfgraph: starting this project's HydraDB node with ${node !== null ? "graph-node" : "docker"} at bolt://${address}\n`,
  );
  const out = openSync(log, "a");
  try {
    if (node !== null) {
      spawn(node, [], { env: { ...process.env, ...env }, stdio: ["ignore", out, out], detached: true }).unref();
    } else {
      if (await runDocker([docker!, "image", "inspect", IMAGE], "ignore", DOCKER_LIMITS.other, address, false)) {
        process.stderr.write("selfgraph: pulling HydraDB image (~180 MB), first run only\n");
        await runDocker([docker!, "pull", IMAGE], out, DOCKER_LIMITS.pull, address);
      }
      await runDocker([docker!, ...startCommand(folder, port).slice(1)], out, DOCKER_LIMITS.other, address);
    }
  } finally {
    closeSync(out);
  }
  return true;
}

/**
 * Whether a write probe failure looks like a node still coming up rather than a real error.
 *
 * @param exc (StoreError): the failure the probe raised.
 * @return (boolean): true while the node plausibly still starts accepting writes.
 */
function startingUp(exc: StoreError): boolean {
  if (exc instanceof TransientError || exc.code === "store_unreachable") return true;
  const texts = [exc.message.toLowerCase()];
  const cause = exc.cause;
  if (cause instanceof Error) texts.push(cause.message.toLowerCase());
  if (typeof cause === "object" && cause !== null && "code" in cause && cause.code != null) {
    texts.push(String(cause.code).toLowerCase());
  }
  return texts.some((text) => NOT_WRITABLE_MARKERS.some((marker) => text.includes(marker)));
}

/**
 * Find the project's node listening on its port, else, when allowed, start it and wait until it listens.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @param start (boolean): start a missing node with graph-node or Docker, as the start_local setting asks.
 * @return (Promise<boolean>): true when this call started the node, false when it was already listening; throws
 *   StoreError with code store_not_started when no node can be found or started.
 */
export async function ensureNode(folder: string, port: number, start = false): Promise<boolean> {
  if (await listening(port)) return false;
  clearLeases(folder);
  const uri = `bolt://127.0.0.1:${port}`;
  const log = join(folder, "node.log");
  const command = startLine(folder, port);
  if (!start) {
    throw new StoreError(
      `no HydraDB node is running for this project at ${uri} and start_local is off; start it with: ${command}, ` +
        `or turn on ${settingHint("start_local")} to let SelfGraph start it with graph-node or docker`,
      { code: "store_not_started", field: "store" },
    );
  }
  if (!(await launch(folder, port, log))) {
    throw new StoreError(
      `no HydraDB node is running for this project at ${uri}, and neither graph-node nor docker is on PATH ` +
        "to start one; install Docker (https://docs.docker.com/get-docker/) and retry, or use a SQLite file " +
        `instead: ${STORE_SQLITE_HINT}`,
      { code: "store_not_started", field: "store" },
    );
  }
  const deadline = Date.now() + START_SECONDS * 1000;
  while (Date.now() < deadline) {
    if (await listening(port)) return true;
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
  throw new StoreError(
    `the HydraDB node for this project did not listen at ${uri} within ${START_SECONDS} seconds; see ${pyRepr(log)}`,
    { code: "store_not_started", field: "store" },
  );
}

export class LocalHydraDBStore extends HydraDBStore {
  readonly folder: string;
  readonly port: number;
  readonly start: boolean;

  /**
   * A HydraDB store on this project's local node, which initialize finds, or starts when allowed.
   *
   * @param folder (string): the project's HydraDB folder, holding the token and the node's data.
   * @param database (string | null): the database, default "default".
   * @param start (boolean): start a missing node with graph-node or Docker.
   */
  constructor(folder: string, database: string | null = null, start = false) {
    const port = nodePort(folder);
    super(`bolt://127.0.0.1:${port}`, { auth: nodeToken(folder), database });
    this.folder = folder;
    this.port = port;
    this.start = start;
  }

  /**
   * Find or start the project's node, check it as HydraDBStore does, and wait until it accepts writes.
   *
   * @return (Promise<void>): resolves once the node accepts writes; throws StoreError when no node is found or
   *   started, another node holds the port, or the node does not accept writes within START_SECONDS.
   */
  override async initialize(): Promise<void> {
    const uri = `bolt://127.0.0.1:${this.port}`;
    const log = join(this.folder, "node.log");
    const started = await ensureNode(this.folder, this.port, this.start);
    const deadline = Date.now() + START_SECONDS * 1000;
    const waitForWrites = started || this.start;
    let initialized = false;
    for (;;) {
      try {
        if (!initialized) {
          await super.initialize();
          initialized = true;
        }
        if (!waitForWrites) return;
        await this.probeWrite();
        return;
      } catch (exc) {
        if (!(exc instanceof StoreError)) throw exc;
        if (exc.code === "store_auth_failed") {
          throw new StoreError(
            `the node at ${uri} rejected this project's token, so another project's HydraDB node or another ` +
              `Bolt service holds port ${this.port}; stop it (a node SelfGraph started with docker is the ` +
              `container selfgraph-hydradb-${this.port}), then start this project's node ` +
              `with: ${startLine(this.folder, this.port)}`,
            { cause: exc, code: "store_not_started", field: "store" },
          );
        }
        if (!waitForWrites || !startingUp(exc)) throw exc;
        if (Date.now() >= deadline) {
          throw new StoreError(
            `the HydraDB node for this project at ${uri} did not accept writes within ${START_SECONDS} seconds; ` +
              `see ${pyRepr(log)}`,
            { cause: exc, code: "store_not_started", field: "store" },
          );
        }
        await new Promise((done) => setTimeout(done, POLL_MS));
      }
    }
  }
}
