import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { maskUri, ValidationError } from "../errors.js";
import { canonicalEntityId, contentHash, normalizeSourceText, sourceVersionId } from "../ids.js";
import { comparePy, isPlainObject, pyJsonDumps, pyRepr, pyStrip, utf8 } from "../internal/py.js";
import { L_ENTITY, L_SOURCE_VERSION } from "../labels.js";
import type { Relation } from "../models.js";
import * as ops from "../ops.js";
import type { GraphPrimitives } from "../protocols.js";
import { decodeEntity } from "../serde.js";
import { typeName } from "../validate.js";
import { type Changes, diffChanges, locate } from "./changes.js";
import { gitBytes, gitOutput } from "./git.js";

export interface GitCommit {
  sha: string;
  parents: string[];
  author: string;
  time: string;
  text: string;
  blobs: Map<string, string>;
  changes: Changes;
}

export interface PullRequest {
  number: number;
  title: string;
  body: string;
}

export interface CommitFacts {
  entities: Array<{ id: string; type: string; name: string; properties: Record<string, unknown> }>;
  relations: Array<{ from_entity: string; type: string; to_entity: string; evidence: Array<{ source_id: string }> }>;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: entity names must not hold control characters
const CONTROL = /[\x00-\x1f\x7f-\x9f]+/g;

/**
 * Take the first line of a text with each run of control characters as a space, so it can name an entity.
 *
 * @param text (string): the text.
 * @param fallback (string): the name to use when the line is blank.
 * @return (string): the cleaned first line, or the fallback.
 */
function oneLine(text: string, fallback: string): string {
  return pyStrip(text.split("\n", 1)[0]!.replace(CONTROL, " ")) || fallback;
}

/**
 * Read the path and new blob id of each file a commit touches from git's raw diff lines.
 *
 * @param raw (string): the commit's diff output.
 * @param prefix (string): the prefix the root's paths take, as code.index names them.
 * @return (Map<string, string>): each prefixed path with its blob after the commit, all zeros when the commit deletes it.
 */
function blobsOf(raw: string, prefix: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of raw.split(/\r\n|\n|\r/)) {
    const tab = line.indexOf("\t");
    if (!line.startsWith(":") || tab < 0) continue;
    out.set(prefix + line.slice(tab + 1), line.slice(1, tab).split(/\s+/)[3]!);
  }
  return out;
}

/**
 * Tell whether a folder is in a git working tree.
 *
 * @param root (string): the folder.
 * @param config (string): the git config file, written once per run.
 * @return (boolean): true when git finds a working tree around the folder.
 */
function inWorkTree(root: string, config: string): boolean {
  try {
    return gitOutput(["rev-parse", "--is-inside-work-tree"], "roots", root, config).trim() === "true";
  } catch (exc) {
    if (exc instanceof ValidationError) return false;
    throw exc;
  }
}

/**
 * Read the newest commits of a revision range that touch a folder, with the lines each one adds.
 *
 * @param root (string): a folder in a git working tree; paths are relative to it.
 * @param name (string): the root as the caller gave it, for errors.
 * @param prefix (string): the prefix the folder's paths take, as code.index names them.
 * @param revisions (string): the revision or range git log takes, such as HEAD or main..HEAD.
 * @param limit (number): the most commits to read.
 * @param config (string): the git config file, written once per run.
 * @return (GitCommit[]): the commits, newest first; throws ValidationError when git fails.
 */
export function readCommits(
  root: string,
  name: string,
  prefix: string,
  revisions: string,
  limit: number,
  config: string,
): GitCommit[] {
  if (!revisions || revisions.startsWith("-")) {
    throw new ValidationError(`revisions must name a revision range, got ${pyRepr(revisions)}`, {
      field: "revisions",
    });
  }
  const marker = randomBytes(16).toString("hex");
  const format = `--format=%x1e${marker}%x00%H%x00%P%x00%an%x00%cI%x00%B%x00${marker}%x00`;
  const args = ["log", format, `--max-count=${limit}`, "--raw", "--no-abbrev", "--patch", "--unified=0"];
  args.push("--no-renames", "--relative", "--diff-merges=first-parent", "--no-color", "--no-ext-diff", "--no-textconv");
  let printed: string;
  try {
    printed = gitOutput([...args, revisions, "--", "."], "revisions", root, config);
  } catch (exc) {
    if (!(exc instanceof ValidationError)) throw exc;
    if (!inWorkTree(root, config)) {
      throw new ValidationError(`code root ${pyRepr(maskUri(name))} is not in a git working tree`);
    }
    throw new ValidationError(exc.message.replaceAll(marker, "<marker>"), { field: exc.field });
  }
  const prefixed = <T>(table: Map<string, T>) => new Map([...table].map(([p, v]) => [prefix + p, v]));
  return printed
    .split(`\x1e${marker}\x00`)
    .slice(1)
    .map((record) => {
      const [sha, parents, author, time, ...rest] = record.split("\x00");
      const body = rest.join("\x00");
      const end = body.indexOf(`\x00${marker}\x00`);
      const message = body.slice(0, end);
      const diff = body.slice(end + marker.length + 2);
      const changes = diffChanges(diff);
      return {
        sha: sha!,
        parents: parents!.split(" ").filter(Boolean),
        author: author!,
        time: time!,
        text: pyStrip(message!) || sha!,
        blobs: blobsOf(diff, prefix),
        changes: { lines: prefixed(changes.lines), gaps: prefixed(changes.gaps), removed: prefixed(changes.removed) },
      };
    });
}

/**
 * Join the commits each root read, keeping a commit several roots share once with all their paths.
 *
 * @param logs (GitCommit[][]): each root's commits, newest first.
 * @return (GitCommit[]): the commits, in the order first read.
 */
export function mergeCommits(logs: GitCommit[][]): GitCommit[] {
  const merged = new Map<string, GitCommit>();
  for (const commit of logs.flat()) {
    const seen = merged.get(commit.sha);
    if (seen === undefined) {
      merged.set(commit.sha, commit);
      continue;
    }
    for (const [path, blob] of commit.blobs) seen.blobs.set(path, blob);
    for (const [path, runs] of commit.changes.lines) seen.changes.lines.set(path, runs);
    for (const [path, gaps] of commit.changes.gaps) seen.changes.gaps.set(path, gaps);
    for (const [path, runs] of commit.changes.removed) seen.changes.removed.set(path, runs);
  }
  return [...merged.values()];
}

/**
 * Check the pull request code.commits links to the commits it reads.
 *
 * @param value (unknown): null or undefined, or an object with number, title, and an optional body.
 * @return (PullRequest | null): the number, title, and body; throws ValidationError when malformed.
 */
export function readPullRequest(value: unknown): PullRequest | null {
  if (value == null) return null;
  const field = "pull_request";
  if (!isPlainObject(value)) {
    throw new ValidationError(`pull_request must be a mapping of number, title, and body, got ${typeName(value)}`, {
      field,
    });
  }
  const unknown = Object.keys(value)
    .filter((k) => !["number", "title", "body"].includes(k))
    .sort(comparePy);
  const { number, body = "" } = value as Record<string, unknown>;
  const title = typeof value.title === "string" ? value.title.replace(CONTROL, " ") : value.title;
  if (unknown.length) throw new ValidationError(`pull_request has unknown key ${pyRepr(unknown[0])}`, { field });
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1) {
    throw new ValidationError(`pull_request number must be a positive integer, got ${pyRepr(number)}`, { field });
  }
  if (typeof title !== "string" || !pyStrip(title)) {
    throw new ValidationError("pull_request title must be non-empty text", { field });
  }
  if (typeof body !== "string") {
    throw new ValidationError(`pull_request body must be text, got ${typeName(body)}`, { field });
  }
  return { number, title: pyStrip(title), body: pyStrip(body) };
}

/**
 * Digest a source's text and the facts it states, so a change to either reads as a change.
 *
 * @param text (string): the source text.
 * @param facts (CommitFacts): the facts, before the digest is stored on their first entity.
 * @return (string): the digest.
 */
function digestOf(text: string, facts: CommitFacts): string {
  return contentHash(utf8(pyJsonDumps({ text: contentHash(utf8(text)), facts }, { sortKeys: true })));
}

/**
 * Find the blob git would store for each file still as the index read it, with git's line endings and filters.
 *
 * @param root (string): the folder the paths were read in.
 * @param prefix (string): the prefix the folder's paths take.
 * @param paths (string[]): the prefixed paths of indexed files.
 * @param current (Map<string, string>): the current version id of each indexed path.
 * @param config (string): the git config file, written once per run.
 * @return (Map<string, string>): the blob id of each file whose text is the indexed version, hashed by one git process.
 */
function worktreeBlobs(
  root: string,
  prefix: string,
  paths: string[],
  current: Map<string, string>,
  config: string,
): Map<string, string> {
  const files = new Map<string, string>();
  for (const path of paths) {
    const name = join(root, path.slice(prefix.length));
    let data: Buffer;
    try {
      data = readFileSync(name);
    } catch {
      continue;
    }
    const text = normalizeSourceText(data.toString("utf8"));
    if (sourceVersionId(path, contentHash(utf8(text))) === current.get(path)) files.set(path, name);
  }
  if (!files.size) return new Map();
  const input = utf8([...files.values()].map((name) => `${name}\n`).join(""));
  const blobs = gitBytes(["hash-object", "--stdin-paths"], "revisions", root, input, config)
    .toString("utf8")
    .split(/\s+/)
    .filter(Boolean);
  return new Map([...files.keys()].map((path, i) => [path, blobs[i]!]));
}

/**
 * Find, per commit, the indexed files it touches and, where the file is still as it left it, its declarations.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param roots (Array<[string, string]>): each folder read, with the prefix its paths take.
 * @param commits (GitCommit[]): the commits.
 * @param config (string): the git config file, written once per run.
 * @param adjacency ((nodes: string[]) => Promise<Map<string, Relation[]>>): reads each entity's current relations.
 * @return (Map<string, string[]>): the sorted ids of each commit's touched File entities and declarations, by sha.
 */
export async function commitTargets(
  store: GraphPrimitives,
  ns: string,
  roots: Array<[string, string]>,
  commits: GitCommit[],
  config: string,
  adjacency: (nodes: string[]) => Promise<Map<string, Relation[]>>,
): Promise<Map<string, string[]>> {
  const paths = [...new Set(commits.flatMap((c) => [...c.blobs.keys()]))].sort(comparePy);
  const ids = new Map(paths.map((p) => [canonicalEntityId(`file:${p}`), p]));
  const files = await ops.nodesById(store, ns, L_ENTITY, [...ids.keys()]);
  const indexed = new Set(
    [...files.entries()]
      .filter(([, props]) => Object.hasOwn(decodeEntity(props).properties, "digest"))
      .map(([fid]) => ids.get(fid)!),
  );
  const rows = await ops.nodesWhere(store, ns, L_SOURCE_VERSION, "source_id", [...indexed].sort(comparePy));
  const current = new Map(rows.filter((r) => r.replaced_by == null).map((r) => [String(r.source_id), String(r.id)]));
  const worktree = new Map<string, string>();
  for (const [root, prefix] of roots) {
    const paths = [...current.keys()].filter((p) => p.startsWith(prefix)).sort(comparePy);
    for (const [path, blob] of worktreeBlobs(root, prefix, paths, current, config)) worktree.set(path, blob);
  }
  const out = new Map<string, string[]>();
  for (const commit of commits) {
    const touched = [...commit.blobs.keys()].filter((p) => indexed.has(p)).sort(comparePy);
    const found = new Set(touched.map((p) => canonicalEntityId(`file:${p}`)));
    const kept = touched.filter((p) => commit.blobs.get(p) === worktree.get(p));
    if (kept.length) {
      const pick = <T>(table: Map<string, T>) =>
        new Map(kept.filter((p) => table.has(p)).map((p) => [p, table.get(p)!]));
      const changes = { lines: pick(commit.changes.lines), gaps: pick(commit.changes.gaps), removed: new Map() };
      for (const e of (await locate(store, ns, changes, null, adjacency)).changed) found.add(e.id);
    }
    out.set(commit.sha, [...found].sort(comparePy));
  }
  return out;
}

/**
 * Build the facts a commit states: its Commit entity, with a digest, and a CHANGES relation per touched target.
 *
 * @param commit (GitCommit): the commit.
 * @param text (string): its message, masked when the graph redacts.
 * @param targets (string[]): the ids of the files and declarations it changes.
 * @return (CommitFacts): the facts, as insert.facts takes them.
 */
export function commitFacts(commit: GitCommit, text: string, targets: string[]): CommitFacts {
  const cid = `commit:${commit.sha}`;
  const properties: Record<string, unknown> = {
    sha: commit.sha,
    author: commit.author,
    parents: commit.parents,
    committed_at: commit.time,
  };
  const facts: CommitFacts = {
    entities: [{ id: cid, type: "Commit", name: oneLine(text, commit.sha), properties }],
    relations: targets.map((target) => ({
      from_entity: cid,
      type: "CHANGES",
      to_entity: target,
      evidence: [{ source_id: cid }],
    })),
  };
  properties.digest = digestOf(text, facts);
  return facts;
}

/**
 * Build the facts a pull request states: its entity, with a digest, and an INCLUDES relation per commit.
 *
 * @param pull (PullRequest): the checked pull request.
 * @param text (string): its source text, masked when the graph redacts.
 * @param commits (GitCommit[]): the commits it includes.
 * @return (CommitFacts): the facts, as insert.facts takes them.
 */
export function pullRequestFacts(pull: PullRequest, text: string, commits: GitCommit[]): CommitFacts {
  const pid = `pullrequest:${pull.number}`;
  const properties: Record<string, unknown> = { number: pull.number };
  const facts: CommitFacts = {
    entities: [{ id: pid, type: "PullRequest", name: oneLine(text, pid), properties }],
    relations: commits
      .map((c) => c.sha)
      .sort(comparePy)
      .map((sha) => ({
        from_entity: pid,
        type: "INCLUDES",
        to_entity: `commit:${sha}`,
        evidence: [{ source_id: pid }],
      })),
  };
  properties.digest = digestOf(text, facts);
  return facts;
}
