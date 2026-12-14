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
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { connect } from "node:net";
import { delimiter, join } from "node:path";
import { StoreError, settingHint } from "../errors.js";
import { pyRepr, pySplit, pyStrip, shellQuote } from "../internal/py.js";
import { HydraDBStore } from "./hydradb.js";

export const IMAGE = "ghcr.io/hydra-db/hydradb:0.5.0";
const START_SECONDS = 60;
const LOCK_SECONDS = START_SECONDS + 10;
const NAME_IN_USE = "is already in use";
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
 * The text a start lock holds, or null when it cannot be read.
 *
 * @param path (string): the lock file.
 * @return (string | null): the text, or null when the file is missing or unreadable.
 */
function readLock(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * Take the lock by linking a fully written file into place, unless another process holds it.
 *
 * The text goes to a draft file first, so no process ever reads a lock that is still being written.
 *
 * @param path (string): the lock file.
 * @return (string | null): the text this process wrote, or null when the lock is already held.
 */
function claim(path: string): string | null {
  const mine = JSON.stringify({ pid: process.pid, at: Math.floor(Date.now() / 1000) });
  const draft = `${path}.${randomBytes(8).toString("hex")}`;
  writeFileSync(draft, mine, { mode: 0o600, flag: "wx" });
  try {
    linkSync(draft, path);
  } catch (exc) {
    if ((exc as NodeJS.ErrnoException).code !== "EEXIST") throw exc;
    return null;
  } finally {
    unlinkSync(draft);
  }
  return mine;
}

/**
 * Whether a lock file's mtime is past the lock age limit.
 *
 * @param path (string): the lock file.
 * @return (boolean): true when the file is older than the limit.
 */
function aged(path: string): boolean {
  try {
    return Date.now() / 1000 - statSync(path).mtimeMs / 1000 > LOCK_SECONDS;
  } catch {
    return false;
  }
}

/**
 * Whether the holder of a start lock is gone: the lock is past its age limit, or on POSIX its pid is dead.
 *
 * A lock that cannot be read or parsed is stale only once it is past the age limit, so a lock another
 * process has yet to finish writing is never taken over.
 *
 * @param path (string): the lock file.
 * @return (boolean): true when the lock may be taken over.
 */
function staleLock(path: string): boolean {
  const text = readLock(path);
  if (text === null) return false;
  let at: number;
  let pid: number;
  try {
    const lock = JSON.parse(text) as { at?: unknown; pid?: unknown };
    at = Number(lock.at);
    pid = Number(lock.pid);
  } catch {
    return aged(path);
  }
  if (!Number.isFinite(at) || !Number.isFinite(pid)) return aged(path);
  if (Date.now() / 1000 - at > LOCK_SECONDS) return true;
  if (process.platform === "win32") return false;
  try {
    process.kill(pid, 0);
  } catch (exc) {
    return (exc as NodeJS.ErrnoException).code === "ESRCH";
  }
  return false;
}

/**
 * Take the project's start lock, taking over a lock whose holder is gone.
 *
 * A takeover moves the lock it judged stale aside, checks that the moved file is still the one it
 * judged, and claims only then; a lock another process replaced in between goes back and stays held.
 *
 * @param folder (string): the project's HydraDB folder.
 * @return (string | null): the text this process holds, or null while another process holds the lock.
 */
function takeLock(folder: string): string | null {
  const path = join(folder, "node.lock");
  const mine = claim(path);
  if (mine !== null) return mine;
  const judged = readLock(path);
  if (judged === null || !staleLock(path)) return null;
  const tomb = `${path}.${randomBytes(8).toString("hex")}.stale`;
  try {
    renameSync(path, tomb);
  } catch {
    return null;
  }
  try {
    if (readLock(tomb) !== judged) {
      try {
        linkSync(tomb, path);
      } catch {}
      return null;
    }
  } finally {
    try {
      unlinkSync(tomb);
    } catch {}
  }
  return claim(path);
}

/**
 * Remove the project's start lock while it still holds this process's own text, never throwing.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param mine (string): the text this process wrote when it took the lock.
 * @return (void): nothing.
 */
function releaseLock(folder: string, mine: string): void {
  const path = join(folder, "node.lock");
  if (readLock(path) !== mine) return;
  try {
    unlinkSync(path);
  } catch {}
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

function which(name: string): string | null {
  const suffixes = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const suffix of suffixes) {
      try {
        accessSync(join(dir, name + suffix), constants.X_OK);
        return join(dir, name + suffix);
      } catch {}
    }
  }
  return null;
}

/**
 * Start the project's node in the background with graph-node from PATH, else with Docker.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @param log (string): the file that takes the launcher's output.
 * @return (Promise<boolean>): false when neither graph-node nor docker is on PATH; throws StoreError when docker run fails.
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
  const out = openSync(log, "a");
  try {
    if (node !== null) {
      spawn(node, [], { env: { ...process.env, ...env }, stdio: ["ignore", out, out], detached: true }).unref();
    } else {
      const run = spawn(docker!, startCommand(folder, port).slice(1), { stdio: ["ignore", out, "pipe"] });
      const errors: Buffer[] = [];
      run.stderr!.on("data", (chunk: Buffer) => errors.push(chunk));
      const status = await new Promise<number>((done) =>
        run.once("close", (code) => done(code ?? 1)).once("error", () => done(1)),
      );
      const stderr = Buffer.concat(errors);
      writeSync(out, stderr);
      const reason = pySplit(stderr.toString("utf8")).join(" ") || `exit status ${status}`;
      if (status !== 0 && !reason.includes(NAME_IN_USE)) {
        throw new StoreError(
          `docker could not start the HydraDB node for this project at bolt://${address}: ${reason}`,
          {
            code: "store_not_started",
            field: "store",
          },
        );
      }
    }
  } finally {
    closeSync(out);
  }
  return true;
}

/**
 * Find the project's node listening on its port, else, when allowed, start it and wait until it listens.
 *
 * @param folder (string): the project's HydraDB folder.
 * @param port (number): the node's Bolt port.
 * @param start (boolean): start a missing node with graph-node or Docker, as the start_local setting asks.
 * @return (Promise<void>): resolves once the node listens; throws StoreError with code store_not_started otherwise.
 */
export async function ensureNode(folder: string, port: number, start = false): Promise<void> {
  if (await listening(port)) return;
  clearLeases(folder);
  const uri = `bolt://127.0.0.1:${port}`;
  const log = join(folder, "node.log");
  const command = startLine(folder, port);
  if (!start) {
    throw new StoreError(
      `no HydraDB node is running for this project at ${uri}; start it with: ${command}, or pass ` +
        `${settingHint("start_local")} to let SelfGraph start it with graph-node or docker`,
      { code: "store_not_started", field: "store" },
    );
  }
  const deadline = Date.now() + START_SECONDS * 1000;
  let held = takeLock(folder);
  while (held === null && !(await listening(port)) && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 250));
    held = takeLock(folder);
  }
  if (held !== null) {
    try {
      if (await listening(port)) return;
      if (!(await launch(folder, port, log))) {
        throw new StoreError(
          `no HydraDB node is running for this project at ${uri}, and neither graph-node nor docker is on PATH ` +
            `to start one; start it with: ${command}`,
          { code: "store_not_started", field: "store" },
        );
      }
      while (Date.now() < deadline) {
        if (await listening(port)) return;
        await new Promise((done) => setTimeout(done, 250));
      }
    } finally {
      releaseLock(folder, held);
    }
  }
  if (await listening(port)) return;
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

  /** Find or start the project's node, then check it as HydraDBStore does, and report a node that rejects the token. @return (Promise<void>): nothing. */
  override async initialize(): Promise<void> {
    await ensureNode(this.folder, this.port, this.start);
    try {
      await super.initialize();
    } catch (exc) {
      if (!(exc instanceof StoreError) || exc.code !== "store_auth_failed") throw exc;
      throw new StoreError(
        `the node at bolt://127.0.0.1:${this.port} rejected this project's token, so another project's ` +
          `HydraDB node or another Bolt service holds port ${this.port}; stop it (a node SelfGraph started ` +
          `with docker is the container selfgraph-hydradb-${this.port}), then start this project's node ` +
          `with: ${startLine(this.folder, this.port)}`,
        { cause: exc, code: "store_not_started", field: "store" },
      );
    }
  }
}
