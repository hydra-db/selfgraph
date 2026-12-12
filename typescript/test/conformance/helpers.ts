import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { KuzuStore, SelfGraph, SQLiteStore } from "../../src/index.js";
import type { Schema } from "../../src/schema.js";
import { reachable, selectedStores, tempKuzu } from "../helpers.js";
import { conformanceStore } from "./ts_side.js";

export const PY = process.env.SELFGRAPH_PY;
const SCRIPT = fileURLToPath(new URL("./py_side.py", import.meta.url));
export const KUZU = tempKuzu("selfgraph-conf-");

export function py(
  cmd:
    | "determinism"
    | "write"
    | "dump"
    | "schema"
    | "supersede"
    | "unmerge"
    | "kuzu_isolation"
    | "exit_codes"
    | "cli_usage_errors"
    | "hydradb_versions"
    | "code_hooks"
    | "insert_with_facts"
    | "code_ignore"
    | "sync_globs"
    | "misspelt_env"
    | "code_walk"
    | "code_parse"
    | "code_facts"
    | "code"
    | "code_resolve"
    | "code_remote"
    | "code_endpoints"
    | "code_self"
    | "code_types"
    | "code_narrow"
    | "code_callbacks"
    | "code_cpp"
    | "code_ruby_php"
    | "code_go"
    | "code_rust"
    | "code_jvm"
    | "code_scala_csharp"
    | "pinned_unicode"
    | "term_folding"
    | "kuzu_statements"
    | "kuzu_cut_update"
    | "kuzu_cut_delete"
    | "kuzu_values"
    | "kuzu_scheme_errors"
    | "kuzu_params"
    | "kuzu_open_errors"
    | "kuzu_versions"
    | "pg_store"
    | "kuzu_read_only"
    | "stored_schema"
    | "token_chunks"
    | "sqlite_files",
  store: string,
  ns: string,
): unknown {
  const out = execFileSync(PY!, [SCRIPT, cmd, store, ns, KUZU], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out);
}

export async function ts<T>(
  store: string,
  ns: string,
  fn: (g: SelfGraph) => Promise<T>,
  options: { schema?: Schema; contradiction?: "supersede"; resolver?: "default" } = {},
): Promise<T> {
  const graph = new SelfGraph(conformanceStore(store, KUZU), { namespace: ns, ...options });
  try {
    await graph.initialize();
    return await fn(graph);
  } finally {
    await graph.close();
    if (store === "kuzu") await KuzuStore.closeDatabase(KUZU);
  }
}

/** Round floats so BM25 scores summed in Python's per-process set order compare equal. */
export function roundFloats(value: unknown): unknown {
  if (typeof value === "number" && !Number.isInteger(value)) return Number(value.toFixed(9));
  if (Array.isArray(value)) return value.map(roundFloats);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, roundFloats(v)]));
  }
  return value;
}

/** Mask what legitimately differs between two runs: wall-clock timestamps, the namespace, and timestamp-hashed source version ids. */
export function mask(value: unknown): unknown {
  if (typeof value === "string") return value.replace(/sv:[0-9a-f]{24}/g, "sv:<sv>");
  if (Array.isArray(value)) return value.map(mask);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => {
        if (k === "invalidated_at" && String((value as Record<string, unknown>).invalidated_by).startsWith("sv:"))
          return [k, "<ts>"];
        if (
          ["created_at", "updated_at", "invalidated_known_at", "reverted_at", "deleted_at", "since", "until"].includes(
            k,
          )
        )
          return [k, "<ts>"];
        if (k === "ns") return [k, "<ns>"];
        if (k === "sync_folder") return [k, "<folder>"];
        if (k === "message") return [k, "<message>"];
        if (k === "evidence_json" && typeof v === "string") return [k, mask(v)];
        if (k === "history_json" && typeof v === "string") return [k, mask(JSON.parse(v))];
        return [mask(k) as string, mask(v)];
      }),
    );
  }
  return value;
}

/** Key source versions and their chunks by source id, since sv ids hash the insert time and sort differently per run. */
export function bySource(snapshot: unknown): unknown {
  const s = snapshot as { source_versions: Array<{ id: string; source_id: string }>; chunks: Record<string, unknown> };
  const svToSource = new Map(s.source_versions.map((sv) => [sv.id, sv.source_id]));
  return {
    ...s,
    source_versions: Object.fromEntries(s.source_versions.map((sv) => [sv.source_id, sv])),
    chunks: Object.fromEntries(Object.entries(s.chunks).map(([sv, c]) => [svToSource.get(sv), c])),
  };
}

export const specs = PY ? selectedStores().filter((spec) => !spec.label) : [];
export const live = new Map<string, boolean>();
for (const spec of specs) live.set(spec.name, await reachable(spec));
if (PY)
  live.set("sqlite", await reachable({ name: "sqlite", transactional: true, make: () => new SQLiteStore(":memory:") }));
