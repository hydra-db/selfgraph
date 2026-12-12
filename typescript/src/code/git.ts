import { execFileSync } from "node:child_process";
import { NotFoundError, ValidationError } from "../errors.js";
import { comparePy, pyRepr } from "../internal/py.js";
import { epochMicros } from "../internal/time.js";
import { L_SOURCE_VERSION } from "../labels.js";
import * as ops from "../ops.js";
import type { GraphPrimitives } from "../protocols.js";
import { decodeSourceVersion } from "../serde.js";
import { GIT_TIMEOUT, gitEnv } from "./remote.js";

export const COMMIT_SOURCE = "git-commit:";
const SHA = /^[0-9a-f]{4,64}$/;

/**
 * Read the safe.directory entries of the user's system and global git config, which the hardened env hides.
 *
 * @return (string[]): one "-c", "safe.directory=..." pair per entry.
 */
function safeDirectories(): string[] {
  const out: string[] = [];
  for (const scope of ["--system", "--global"]) {
    let printed = "";
    try {
      printed = execFileSync("git", ["config", scope, "--get-all", "safe.directory"], {
        stdio: ["ignore", "pipe", "ignore"],
        timeout: GIT_TIMEOUT * 1000,
        windowsHide: true,
      }).toString("utf8");
    } catch {}
    for (const value of printed.split(/\r?\n/).filter(Boolean)) out.push("-c", `safe.directory=${value}`);
  }
  return out;
}

/**
 * Run one read-only git command in a working tree and return what it prints.
 *
 * @param args (string[]): the git arguments.
 * @param field (string): the argument or flag at fault when git fails.
 * @param cwd (string | undefined): the working directory, or undefined for the current one.
 * @return (string): git's standard output; throws ValidationError naming git's own message when git fails.
 */
export function gitOutput(args: string[], field: string, cwd?: string): string {
  try {
    return execFileSync("git", [...safeDirectories(), "-c", "core.quotePath=false", ...args], {
      cwd,
      env: gitEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT * 1000,
      maxBuffer: Number.POSITIVE_INFINITY,
      windowsHide: true,
    }).toString("utf8");
  } catch (exc) {
    const error = exc as NodeJS.ErrnoException & { stderr?: Buffer };
    if (error.code === "ENOENT") throw new ValidationError("git is not installed or not on PATH", { field });
    if (error.code === "ETIMEDOUT") {
      throw new ValidationError(`git ${args.join(" ")} failed: no answer in ${GIT_TIMEOUT} seconds`, { field });
    }
    const reason = (error.stderr?.toString("utf8") ?? "").trim().split(/\r\n|\n|\r/)[0];
    const detail = reason ? `: ${reason}` : "";
    throw new ValidationError(`git ${args.join(" ")} failed${detail}`, { field });
  }
}

/**
 * Read the HEAD commit of the git work tree a root sits in, the files under it that match it, and those deleted.
 *
 * @param root (string): the real root directory.
 * @return ([string, Set<string>, string[]] | null): the commit SHA, the root-relative paths whose content is the commit's, and the root-relative paths of the commit missing from the work tree, or null when the root is in no git work tree with a commit.
 */
export function workTreeCommit(root: string): [string, Set<string>, string[]] | null {
  try {
    const commit = gitOutput(["rev-parse", "--verify", "HEAD^{commit}"], "roots", root).trim();
    const tracked = new Set(gitOutput(["ls-tree", "-r", "-z", "--name-only", "HEAD"], "roots", root).split("\0"));
    for (const path of gitOutput(["diff", "--name-only", "-z", "--relative", "HEAD"], "roots", root).split("\0")) {
      tracked.delete(path);
    }
    const deleted = gitOutput(["diff", "--name-only", "-z", "--relative", "--diff-filter=D", "HEAD"], "roots", root);
    return [commit, tracked, deleted.split("\0").filter(Boolean)];
  } catch (exc) {
    if (exc instanceof ValidationError) return null;
    throw exc;
  }
}

/**
 * Map a git commit, or its nearest indexed ancestor, to the end of the last clean index run at it.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param atCommit (unknown): a full or unique short commit SHA.
 * @param knownAt (unknown): the known_at also given, which must be null.
 * @return (Promise<Date>): the knowledge time to read at; throws ValidationError for a bad or ambiguous SHA, and NotFoundError when neither the commit nor an ancestor of it was indexed.
 */
export async function commitKnownAt(
  store: GraphPrimitives,
  ns: string,
  atCommit: unknown,
  knownAt: unknown,
): Promise<Date> {
  if (typeof atCommit !== "string" || !SHA.test(atCommit.toLowerCase())) {
    throw new ValidationError(`at_commit must be a commit SHA of 4 to 64 hex digits, got ${pyRepr(atCommit)}`, {
      field: "at_commit",
    });
  }
  if (knownAt != null) throw new ValidationError("pass at_commit or known_at, not both", { field: "at_commit" });
  const sha = atCommit.toLowerCase();
  const stamped = new Map<string, Date>();
  for await (const rows of ops.scanNodes(store, ns, L_SOURCE_VERSION)) {
    for (const version of rows.map(decodeSourceVersion)) {
      const commit = version.metadata.commit;
      if (typeof commit !== "string" || !version.source_id.startsWith(COMMIT_SOURCE)) continue;
      const seen = stamped.get(commit);
      if (seen === undefined || epochMicros(version.created_at) > epochMicros(seen)) {
        stamped.set(commit, version.created_at);
      }
    }
  }
  const matches = [...stamped.keys()].filter((commit) => commit.startsWith(sha)).sort(comparePy);
  if (matches.length > 1) {
    throw new ValidationError(
      `at_commit ${pyRepr(sha)} matches ${matches.length} indexed commits, ${matches.slice(0, 3).join(", ")}; give more digits`,
      { field: "at_commit" },
    );
  }
  if (matches.length) return stamped.get(matches[0]!)!;
  let ancestors: string[] = [];
  try {
    ancestors = gitOutput(["rev-list", sha, "--"], "at_commit").split(/\s+/).filter(Boolean);
  } catch (exc) {
    if (!(exc instanceof ValidationError)) throw exc;
  }
  const found = ancestors.find((commit) => stamped.has(commit));
  if (found === undefined) {
    throw new NotFoundError(
      "Commit",
      sha,
      `no code index run with a clean work tree at commit ${pyRepr(sha)} or an ancestor of it in namespace ${pyRepr(ns)}; ` +
        "index the repository at that commit with no uncommitted changes, or run from inside the repository so git " +
        "rev-list can find an indexed ancestor",
    );
  }
  return stamped.get(found)!;
}

interface CommitReadOptions {
  as_of?: unknown;
  known_at?: unknown;
  valid_from?: unknown;
  valid_to?: unknown;
  valid_mode?: unknown;
  at_commit?: unknown;
}

/**
 * Resolve the time a read goes by, with at_commit setting known_at to the time the graph held that commit's code.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param given (ops.AsOf | null): as_of, known_at, and any valid_from to valid_to range as parsed.
 * @param options (CommitReadOptions): the read's time options.
 * @return (Promise<ops.AsOf | null>): the time to read at, as readAt returns it.
 */
export async function readAtCommit(
  store: GraphPrimitives,
  ns: string,
  given: ops.AsOf | null,
  options: CommitReadOptions,
): Promise<ops.AsOf | null> {
  if (options.at_commit == null) return ops.readAt(store, ns, given);
  const known = await commitKnownAt(store, ns, options.at_commit, options.known_at);
  const { as_of, valid_from, valid_to, valid_mode } = options;
  return ops.readAt(store, ns, ops.parseAsOf(as_of, known, valid_from, valid_to, valid_mode));
}
