import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { version } from "../../package.json";
import type { GraphAccess } from "../access.js";
import { ValidationError } from "../errors.js";
import { dumps } from "../internal/json.js";
import { packageRequire } from "../internal/optional.js";
import { comparePy, utf8 } from "../internal/py.js";
import { L_CODE_INDEX } from "../labels.js";
import type { CodeFile, CodeIndexResult, CodeLimits } from "../models.js";
import * as ops from "../ops.js";
import type { GraphPrimitives } from "../protocols.js";
import type { Walk } from "./files.js";
import { DATA, LANGUAGES } from "./languages.js";
import * as parse from "./parse.js";

const STATE_VERSION = "v1";
const CHUNK_CHARS = 32_768;

function pkgVer(pkgName: string, target: string): string {
  try {
    for (let dir = dirname(packageRequire().resolve(target)), p = ""; dir !== p; p = dir, dir = dirname(dir)) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>;
        if (pkg.name === pkgName && typeof pkg.version === "string") return pkg.version;
      } catch {}
    }
    return "present";
  } catch {
    return "";
  }
}

/** Fingerprint installed tree-sitter runtime and grammars. @param check ((language: string) => boolean): availability. @return ([string, string][]): versions. */
export function grammarVersions(check: (language: string) => boolean = parse.available): [string, string][] {
  const entries: [string, string][] = [["_runtime", pkgVer(DATA.runtime.npm, DATA.runtime.npm)]];
  for (const langId of [...LANGUAGES.keys()].sort(comparePy)) {
    const spec = LANGUAGES.get(langId)!.grammar;
    if (spec) entries.push([langId, check(langId) ? pkgVer(spec.npm, `${spec.npm}/${spec.wasm}`) || "present" : ""]);
  }
  return entries;
}

/** Hash every input that determines a code.index run. @param meta (Record<string, unknown>): metadata. @param found (Walk): walk. @param commits (ReadonlyArray<readonly [string, Set<string>, string[]] | null>): git state. @return (string): hex SHA-256. */
export function indexHash(
  meta: Record<string, unknown>,
  found: Walk,
  commits: ReadonlyArray<readonly [string, Set<string>, string[]] | null>,
): string {
  const byRoot = new Map<number, string[]>();
  for (const s of found.files) {
    const paths = byRoot.get(s.root) ?? [];
    if (!byRoot.has(s.root)) byRoot.set(s.root, paths);
    paths.push(s.path);
  }
  const envelope = {
    v: STATE_VERSION,
    sdk: "typescript",
    ...meta,
    rules: found.rules.map((r) => [r.base, r.negate, r.dirOnly, r.raw]),
    ignored: found.ignored,
    skipped: found.skipped.map((s) => [s.path, s.reason, s.message]),
    notices: found.notices.map((n) => [n.path, n.line, n.code, n.message]),
    commits: commits.map((s, i) =>
      s === null ? null : [s[0], (byRoot.get(i) ?? []).map((p) => s[1].has(p)), [...s[2]].sort(comparePy)],
    ),
  };
  const hasher = createHash("sha256")
    .update(utf8(JSON.stringify(envelope)))
    .update(`\0${found.files.length}\0`);
  for (const s of found.files) {
    for (const part of [String(s.root), s.path, s.source_id, s.language, s.context ? "1" : "0", s.text]) {
      const data = utf8(part);
      hasher.update(`${data.byteLength}:`).update(data);
    }
  }
  return hasher.digest("hex");
}

function validResult(v: unknown): v is CodeIndexResult {
  const r = v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  const t = r?.totals as Record<string, unknown> | undefined;
  const ok =
    r && [r.roots, r.files, r.skipped, r.notices, r.warnings].every(Array.isArray) && typeof r.ignored === "number";
  return Boolean(
    ok && typeof t?.entities === "number" && typeof t?.relations === "number" && t.files && typeof t.files === "object",
  );
}

async function readState(
  store: GraphPrimitives,
  ns: string,
  expectedHash: string,
  generation: string | null,
): Promise<CodeIndexResult | null> {
  const node = await store.getNode(ns, L_CODE_INDEX, L_CODE_INDEX);
  if (node === null || node.hash !== expectedHash || node.generation !== (generation ?? "")) return null;
  const chunks = node.chunks ?? 0;
  if (typeof chunks !== "number" || !Number.isInteger(chunks) || chunks < 0) return null;
  let raw: unknown = node.payload;
  if (chunks > 0) {
    const pub = node.pub;
    if (typeof pub !== "string" || !pub) return null;
    const ids = Array.from({ length: chunks }, (_, i) => `${L_CODE_INDEX}:${i}`);
    const rows = await ops.nodesById(store, ns, L_CODE_INDEX, ids);
    const parts = ids.map((cid) => (rows.get(cid)?.pub === pub ? rows.get(cid)?.data : undefined));
    if (parts.some((p) => typeof p !== "string")) return null;
    raw = parts.join("");
  }
  if (typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return validResult(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Compute the run digest and return a cached result when inputs and graph are unchanged. @param graph (GraphAccess): graph. @param meta (Record<string, unknown>): metadata. @param found (Walk): walk. @param commits (ReadonlyArray<readonly [string, Set<string>, string[]] | null>): git. @param bounds (CodeLimits): limits. @param check ((language: string) => boolean): availability. @return (Promise<[string, string | null, CodeIndexResult | null]>): digest, write generation, and optional hit. */
export async function checkCache(
  graph: GraphAccess,
  meta: Record<string, unknown>,
  found: Walk,
  commits: ReadonlyArray<readonly [string, Set<string>, string[]] | null>,
  bounds: CodeLimits,
  check: (language: string) => boolean,
): Promise<[string, string | null, CodeIndexResult | null]> {
  if (graph.store.seedCandidates) return ["", null, null];
  await graph.ensureReady();
  const langs = Array.isArray(meta.languages) ? [...new Set(meta.languages as string[])].sort(comparePy) : null;
  const rawCfgs = Array.isArray(meta.configs) ? (meta.configs as Record<string, string>[]) : [];
  const cfgs = rawCfgs.map((c) => Object.entries(c).sort(([a], [b]) => comparePy(a, b)));
  const skey = graph.schema === null ? "" : dumps(graph.schema);
  const env: Record<string, unknown> = { ...meta, version, languages: langs, configs: cfgs };
  env.grammars = grammarVersions(check);
  env.schema = [skey, graph.schemaMode];
  const digest = indexHash(env, found, commits);
  const [gen, hit] = await graph.read(async (store, ns) => {
    const token = await ops.writeGeneration(store, ns);
    return [token, await readState(store, ns, digest, token)] as const;
  });
  if (hit !== null) {
    for (const k of ["entities", "relations"] as const) {
      if (hit.totals[k] > bounds[k]) {
        throw new ValidationError(
          `code index exceeds ${bounds[k]} ${k}; index a narrower folder or raise the ${k} limit`,
        );
      }
    }
  }
  return [digest, gen, hit];
}

/** Persist the unchanged result state in the graph unless another write raced this run. @param graph (GraphAccess): graph. @param token (readonly [string, string | null, boolean, boolean]): digest, expected, ok, wrote. @param counts (readonly [number, number]): fileCount and factCount. @param result (CodeIndexResult): completed result. @return (Promise<void>): nothing. */
export async function saveCache(
  graph: GraphAccess,
  token: readonly [string, string | null, boolean, boolean],
  counts: readonly [number, number],
  result: CodeIndexResult,
): Promise<void> {
  const [digest, expected, continuous, wrote] = token;
  const kept: CodeFile[] = result.files
    .filter((f) => f.status !== "removed")
    .map((f) => ({ ...f, status: "unchanged", source_diff: null }));
  if (!digest || !continuous || (!counts[0] && !wrote) || kept.length !== counts[1]) return;
  if (!wrote && (await graph.read((store) => graph.schemaPending(store)))) return;
  const ents = kept.reduce((s, f) => s + f.entities, 0);
  const rels = kept.reduce((s, f) => s + f.relations, 0);
  const fCounts = { added: 0, updated: 0, unchanged: kept.length, removed: 0 };
  const totals = { files: fCounts, skipped: result.skipped.length, entities: ents, relations: rels, retired: 0 };
  const raw = JSON.stringify({
    ...result,
    files: kept,
    warnings: result.warnings.filter((w) => w.code === "grammar_missing"),
    totals,
  });
  const n = raw.length > CHUNK_CHARS ? Math.ceil(raw.length / CHUNK_CHARS) : 0;
  const pieces = Array.from({ length: n }, (_, i) => raw.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS));
  const pub = randomBytes(16).toString("hex");
  const k = L_CODE_INDEX;
  await graph.write(async (tx, ns) => {
    if ((await ops.writeGeneration(tx, ns)) !== expected) return;
    const prev = (await tx.getNode(ns, k, k))?.chunks;
    const old = typeof prev === "number" && Number.isInteger(prev) && prev > 0 ? prev : 0;
    const rows: [string, Record<string, unknown>][] = pieces.map((data, i) => [
      `${k}:${i}`,
      { id: `${k}:${i}`, pub, data },
    ]);
    if (rows.length) await tx.upsertNodes(ns, k, rows);
    const doc = { id: k, hash: digest, generation: expected ?? "", pub, chunks: pieces.length };
    await tx.upsertNode(ns, k, k, { ...doc, payload: pieces.length ? "" : raw });
    if (old > pieces.length) {
      const stale = Array.from({ length: old - pieces.length }, (_, i) => `${k}:${pieces.length + i}`);
      await tx.deleteNodes(ns, k, stale);
    }
  }, false);
}
