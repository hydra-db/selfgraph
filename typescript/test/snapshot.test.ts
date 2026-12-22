import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { beforeAll, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";

import { relationId, SelfGraph, SQLiteStore, type ValidationError } from "../src/index.js";
import { L_CHUNK, L_ENTITY, L_SOURCE, L_SOURCE_VERSION, L_TOMBSTONE, L_TRACE, LABELS } from "../src/labels.js";
import { toJsonable } from "../src/output.js";
import type { GraphPrimitives } from "../src/protocols.js";
import { defaultStorePath } from "../src/runtime.js";
import { type SnapshotEdge, type SnapshotEnd, type SnapshotNode, snapshotRows } from "../src/snapshot.js";
import {
  buildCli,
  forEachStore,
  freshGraphs,
  runCli,
  SINGLE_EMPLOYER,
  type StoreSpec,
  tempDir,
  worksAt,
} from "./helpers.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");
const END = { kind: "end", nodes: 0, edges: 0 };
const CUT =
  "snapshot has no end row with kind 'end' and its node and edge counts, so it may be cut off; nothing was written";

vi.mock("../src/stores/localHydradb.js", async (importOriginal) => {
  const { SQLiteStore } = await import("../src/stores/sqlite.js");
  class LocalHydraDBStore extends SQLiteStore {
    readonly port = 7687;
    readonly folder: string;
    constructor(folder: string) {
      super(join(folder, "node.sqlite"));
      this.folder = folder;
    }
  }
  return { ...(await importOriginal<object>()), LocalHydraDBStore };
});
const asked = vi.hoisted(() => ({ answer: "", prompts: [] as string[] }));
vi.mock("node:readline/promises", () => ({
  createInterface: () => ({
    question: async (prompt: string) => {
      asked.prompts.push(prompt);
      return asked.answer;
    },
    close: () => {},
  }),
}));
const ANN_ACME = relationId("person:ann", "WORKS_AT", "company:acme");
const ANN_GLOBEX = relationId("person:ann", "WORKS_AT", "company:globex");
const ANN = { type: "Person", name: "Ann" };
const ACME = { type: "Company", name: "Acme" };

async function instant(): Promise<Date> {
  await new Promise((r) => setTimeout(r, 10));
  const stamp = new Date();
  await new Promise((r) => setTimeout(r, 10));
  return stamp;
}

/**
 * Fill a graph with a source passage, a retired relation version, and a merge, then take a time after all of it.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<Date>): a time after every write.
 */
async function fill(g: SelfGraph): Promise<Date> {
  const facts = { entities: [ANN, ACME], relations: [worksAt("person:ann", "company:acme", 2020)] };
  await g.insert.text("Ann works at Acme since 2020.", { source_id: "cv", facts });
  const more = [
    { type: "Company", name: "Globex" },
    { type: "Person", name: "Annie" },
  ];
  await g.insert.facts({ entities: more, relations: [worksAt("person:ann", "company:globex", 2021)] });
  await g.entities.merge("person:ann", "person:annie");
  return instant();
}

/**
 * Read what a restore must keep: search hits, as_of and known_at reads, relation versions, and merges.
 *
 * @param g (SelfGraph): the graph.
 * @param held (Date): a time after the original writes.
 * @return (Promise<Record<string, unknown>>): the reads.
 */
async function view(g: SelfGraph, held: Date): Promise<Record<string, unknown>> {
  const ids = async (at: { as_of?: Date; known_at?: Date }) =>
    (await g.retrieve("Ann", at)).subgraph.relations.map((r) => r.id).sort();
  return {
    hits: (await g.search("Ann Acme")).hits.map((hit) => [hit.kind, hit.id]),
    as_of: await ids({ as_of: new Date("2020-06-01T00:00:00Z") }),
    known_at: await ids({ known_at: held }),
    versions: toJsonable(await g.relations.versions(ANN_ACME)),
    merges: toJsonable((await g.entities.merges("person:ann")).items),
  };
}

/**
 * Count the nodes of each label and the edges of each label pair the store holds for the graph's namespace.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<Record<string, number>>): the nonzero counts by label or label pair.
 */
async function stored(g: SelfGraph): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const label of LABELS) counts[label] = await g.store.countNodesInNs(g.namespace, label);
  for (const [a, b, , n] of await g.store.countEdgeVersionsInNs(g.namespace)) {
    counts[`${a}->${b}`] = (counts[`${a}->${b}`] ?? 0) + n;
  }
  return Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0));
}

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "snapshot");
  const employer = () => open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });

  it("restores sources, passages, versions, merges, and timestamps", async () => {
    const g = employer();
    const held = await fill(g);
    const rows = await g.exportSnapshot();
    const back = employer();
    expect(await back.importSnapshot(rows)).toEqual({ nodes: rows.length - 7, edges: 4 });
    const again = await back.exportSnapshot();
    expect(again[0]).toEqual({ kind: "snapshot", version: 1, namespace: back.namespace });
    expect(again.slice(1)).toEqual(rows.slice(1));
    const seen = await view(back, held);
    expect(seen).toEqual(await view(g, held));
    const version = (await g.relations.evidence(ANN_ACME)).items[0]!.source_version;
    expect(seen.hits).toContainEqual(["passage", `${version}:chunk:0`]);
    expect([seen.as_of, seen.known_at]).toEqual([[ANN_ACME], [ANN_GLOBEX]]);
    const retired = (await back.relations.versions(ANN_ACME)).map((v) => v.invalidated_at?.toISOString());
    expect(retired).toEqual(["2021-01-01T00:00:00.000Z"]);
  });

  it("counts each kind a drop deletes with dry_run and writes nothing", async () => {
    const g = employer();
    await fill(g);
    await g.entities.delete("company:globex");
    const pref = await g.preferences.create("person:ann", "employer", "company:acme");
    await g.preferences.update(pref.id, { strength: 0.5 });
    await g.decisions.create("Pick Acme", { outcome_entity: "company:acme" });
    const held = await stored(g);
    const counts = {
      namespace: g.namespace,
      nodes: Object.entries(held)
        .filter(([key]) => !key.includes("->") && !["WriteGeneration", "EdgeKey", "EntityKey"].includes(key))
        .reduce((n, [, c]) => n + c, 0),
      entities: held[L_ENTITY],
      relations: 1,
      relation_history: (held[`${L_ENTITY}->${L_ENTITY}`] ?? 0) - 1,
      preferences: 1,
      preference_history: 1,
      decisions: 1,
      sources: held[L_SOURCE],
      source_versions: held[L_SOURCE_VERSION],
      passages: held[L_CHUNK],
      tombstones: held[L_TOMBSTONE],
      has_schema: true,
    };
    const other = new SelfGraph(g.store, { namespace: `${g.namespace}_other` });
    await other.insert.facts({ entities: [ANN, ACME], relations: [worksAt("person:ann", "company:acme")] });
    const nodes = vi.spyOn(g.store, "countNodesByNs");
    const edges = vi.spyOn(g.store, "countEdgesByNs");
    const preview = await g.dropNamespace({ dry_run: true, confirm: g.namespace });
    expect(nodes).not.toHaveBeenCalled();
    expect(edges).not.toHaveBeenCalled();
    nodes.mockRestore();
    edges.mockRestore();
    expect(preview).toEqual({ ...counts, dry_run: true });
    expect(await stored(g)).toEqual(held);
    expect(await g.dropNamespace()).toEqual({ ...preview, dry_run: false });
    expect((await other.dropNamespace()).relations).toBe(1);
    expect(await stored(g)).toEqual({});
  });

  it("rejects an edge whose endpoint is not a node row", async () => {
    const g = employer();
    await g.insert.facts({ entities: [ANN, ACME], relations: [worksAt("person:ann", "company:acme", 2020)] });
    const rows = await g.exportSnapshot();
    const end = rows.at(-1) as SnapshotEnd;
    const kept = rows.slice(0, -1).filter((r) => !(r.kind === "node" && r.props.id === "company:acme"));
    kept.push({ ...end, nodes: end.nodes - 1 });
    const edge = kept.findIndex((r) => r.kind === "edge" && r.to_id === "company:acme");
    const thrown = await employer()
      .importSnapshot(kept)
      .catch((e: unknown) => e);
    expect([(thrown as Error).message, (thrown as ValidationError).code, (thrown as ValidationError).field]).toEqual([
      `snapshot row ${edge} is an edge whose to node Entity 'company:acme' is not a node row in the snapshot`,
      "invalid_argument",
      "snapshot",
    ]);
  });

  it("refuses a row a read would reject before writing", async () => {
    const g = employer();
    await fill(g);
    await g.preferences.create("person:ann", "employer", "company:acme");
    await g.decisions.create("Join Acme", { steps: [ANN_ACME], actor_entity: "person:ann" });
    const rows = await g.exportSnapshot();
    const back = employer();
    const picks = [
      rows.findIndex((r) => r.kind === "node" && r.label === L_ENTITY),
      rows.findIndex((r) => r.kind === "node" && r.label === L_TRACE),
      rows.findIndex((r) => r.kind === "edge" && r.type === "WORKS_AT"),
      rows.findIndex((r) => r.kind === "edge" && r.type === "PREFERS"),
    ];
    for (const i of picks) {
      const row = rows[i] as SnapshotNode | SnapshotEdge;
      const props = row.props as { id: string };
      const what = row.kind === "node" ? `${row.label} node` : `${row.type} edge`;
      const bad = rows.with(i, { ...row, props: { ...props, created_at: "yesterday" } });
      const thrown = await back.importSnapshot(bad).catch((e: unknown) => e);
      const { code, field } = thrown as ValidationError;
      expect([(thrown as Error).message, code, field]).toEqual([
        `snapshot row ${i} holds a malformed ${what} '${props.id}' that reads would reject; nothing was written`,
        "invalid_argument",
        "snapshot",
      ]);
    }
    expect((await back.exportSnapshot()).slice(1)).toEqual([END]);
    expect((await back.importSnapshot(rows)).edges).toBe((rows.at(-1) as SnapshotEnd).edges);
    expect((await back.exportSnapshot()).slice(1)).toEqual(rows.slice(1));
  });
}

await forEachStore("snapshot", suite);

it("keeps real target labels when ids repeat across labels", async () => {
  const nodes: Record<string, { id: string; ns: string }[]> = {
    Profile: [
      { id: "p", ns: "sq" },
      { id: "x", ns: "sq" },
    ],
    Source: [{ id: "x", ns: "sq" }],
  };
  const knows = { type: "KNOWS", from_id: "p", to_id: "x", props: { id: "e1" } };
  const cites = { type: "CITES", from_id: "p", to_id: "x", props: { id: "e2" } };
  const reader = {
    matchNodes: async (_ns: string, label: string, options: { id_gt?: string | null; limit?: number } = {}) =>
      (nodes[label] ?? []).filter((n) => !options.id_gt || n.id > options.id_gt).slice(0, options.limit),
    matchEdges: async (
      _ns: string,
      options: { from_label?: string; to_label?: string | null; skip?: number; limit?: number } = {},
    ) => {
      if (options.from_label !== "Profile") return [];
      const found = options.to_label === "Profile" ? [knows] : options.to_label === "Source" ? [cites] : [knows];
      return found.slice(options.skip ?? 0, (options.skip ?? 0) + (options.limit ?? found.length));
    },
  } as unknown as GraphPrimitives;
  const rows = await snapshotRows(reader, "sq");
  expect(rows.flatMap((row) => (row.kind === "edge" ? [[row.type, row.to_label]] : []))).toEqual([
    ["KNOWS", "Profile"],
    ["CITES", "Source"],
  ]);
});

const dir = tempDir("sg-snapshot-cli-");
const cli = (ns: string, args: string[]) =>
  runCli(["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", ns, ...args], {
    env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined },
  });

beforeAll(buildCli);

it.skipIf(sqlite === undefined)("drop-namespace asks for the namespace name on a terminal", async () => {
  const path = join(dir, "tty.sqlite");
  const g = new SelfGraph(new SQLiteStore(path), { namespace: "tty" });
  await g.entities.create("Ann", "Person");
  await g.close();
  const written = (_chunk: unknown, ...rest: unknown[]) => {
    (rest.find((arg) => typeof arg === "function") as (() => void) | undefined)?.();
    return true;
  };
  const out = vi.spyOn(process.stdout, "write").mockImplementation(written);
  const err = vi.spyOn(process.stderr, "write").mockImplementation(written);
  const tty = process.stdin.isTTY;
  process.stdin.isTTY = true;
  const args = ["--store", "sqlite", "--uri", path, "--namespace", "tty", "drop-namespace", "--yes"];
  try {
    asked.answer = "other";
    expect(await main(args)).toBe(2);
    asked.answer = "tty\n";
    expect(await main(args)).toBe(0);
  } finally {
    process.stdin.isTTY = tty;
    out.mockRestore();
    err.mockRestore();
  }
  expect(asked.prompts).toEqual(["type the namespace name to drop 'tty': ", "type the namespace name to drop 'tty': "]);
  const after = new SelfGraph(new SQLiteStore(path), { namespace: "tty" });
  expect(await after.namespaces()).toEqual([]);
  await after.close();
});

it("exports snapshot JSONL that import snapshot restores", () => {
  const input = join(dir, "facts.json");
  writeFileSync(input, JSON.stringify({ entities: [ANN, ACME], relations: [worksAt("person:ann", "company:acme")] }));
  expect(cli("source", ["insert", "facts", input]).code).toBe(0);
  const lines = (cli("source", ["export", "snapshot"]).out as string).trim().split("\n");
  const rows = lines.map((line) => JSON.parse(line));
  expect(rows[0]).toEqual({ kind: "snapshot", version: 1, namespace: "source" });
  const file = join(dir, "graph.jsonl");
  const count = (kind: string) => rows.filter((row) => row.kind === kind).length;
  const counts = { nodes: count("node"), edges: count("edge") };
  expect(cli("source", ["export", "snapshot", file]).out).toEqual({ file, ...counts });
  expect(cli("copy", ["import", "snapshot", file]).out).toEqual({ file, ...counts });
  const copied = (cli("copy", ["export", "snapshot"]).out as string).trim().split("\n");
  expect(copied.slice(1)).toEqual(lines.slice(1));
  const cut = join(dir, "cut.jsonl");
  writeFileSync(cut, `${lines.slice(0, 2).join("\n")}\n`);
  const failed = cli("cut", ["import", "snapshot", cut]);
  expect([failed.code, failed.err.split("\n")[0]]).toEqual([2, `error[invalid_argument]: ${CUT}`]);
  expect((cli("cut", ["export", "snapshot"]).out as string).trim().split("\n").length).toBe(2);
});

it("exports snapshot and facts to stdout for a dash", () => {
  const input = join(dir, "dash.json");
  writeFileSync(input, JSON.stringify({ entities: [ANN, ACME], relations: [worksAt("person:ann", "company:acme")] }));
  expect(cli("dash", ["insert", "facts", input]).code).toBe(0);
  const cwd = mkdtempSync(join(dir, "cwd-"));
  const dash = (args: string[]) =>
    runCli(["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", "dash", "export", ...args], {
      env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined },
      cwd,
    }).out;
  expect(dash(["snapshot", "-"])).toEqual(cli("dash", ["export", "snapshot"]).out);
  expect(dash(["facts", "-"])).toEqual(cli("dash", ["export", "facts"]).out);
  expect(readdirSync(cwd)).toEqual([]);
});

it.skipIf(sqlite === undefined)("migrates a SQLite source into the project's local HydraDB node", () => {
  const home = join(dir, "node-home");
  mkdirSync(join(home, "app", ".git"), { recursive: true });
  const env = { HOME: home, USERPROFILE: home, PATH: home, SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined };
  const options = { cwd: join(home, "app"), env };
  const created = runCli(["--store", "sqlite", "entity", "create", "--name", "Ann", "--type", "Person"], options);
  expect(created.code).toBe(0);
  const moved = runCli(["migrate"], options);
  expect(moved.code).toBe(1);
  expect(moved.err).toMatch(
    /^error\[store_not_started\]: no HydraDB node is running for this project at bolt:\/\/127\.0\.0\.1:/m,
  );
  const node = readdirSync(join(home, ".selfgraph", "projects")).find((name) => name.endsWith(".hydradb"));
  expect(existsSync(join(home, ".selfgraph", "projects", node!, "migrated"))).toBe(false);
});

async function inSqliteNode(
  body: (paths: { source: string; node: string; marker: string }) => Promise<void>,
): Promise<{ out: string; err: string }> {
  const home = mkdtempSync(join(dir, "node-"));
  mkdirSync(join(home, "app", ".git"), { recursive: true });
  const [cwd, env] = [process.cwd(), { ...process.env }];
  const chunks = { out: "", err: "" };
  const capture =
    (key: "out" | "err") =>
    (chunk: unknown, ...rest: unknown[]) => {
      chunks[key] += String(chunk);
      (rest.find((arg) => typeof arg === "function") as (() => void) | undefined)?.();
      return true;
    };
  const out = vi.spyOn(process.stdout, "write").mockImplementation(capture("out"));
  const err = vi.spyOn(process.stderr, "write").mockImplementation(capture("err"));
  try {
    Object.assign(process.env, { HOME: home, SELFGRAPH_STORE: "" });
    delete process.env.SELFGRAPH_URI;
    process.chdir(join(home, "app"));
    const folder = defaultStorePath("hydradb");
    mkdirSync(folder, { recursive: true });
    await body({
      source: defaultStorePath("sqlite"),
      node: join(folder, "node.sqlite"),
      marker: join(folder, "migrated"),
    });
  } finally {
    out.mockRestore();
    err.mockRestore();
    process.chdir(cwd);
    process.env = env;
  }
  return chunks;
}

async function seed(path: string, namespace: string, remove = false): Promise<void> {
  const g = new SelfGraph(new SQLiteStore(path), { namespace });
  const entity = await g.entities.create("Ann", "Person");
  if (remove) await g.entities.delete(entity.id);
  await g.close();
}

async function held(path: string, namespaces: string[]): Promise<string[]> {
  const g = new SelfGraph(new SQLiteStore(path));
  const found: string[] = [];
  for (const namespace of namespaces) {
    if ((await new SelfGraph(g.store, { namespace }).exportSnapshot()).length > 2) found.push(namespace);
  }
  await g.close();
  return found;
}

it.skipIf(sqlite === undefined)("drops what an interrupted copy wrote into the node", async () => {
  const real = SelfGraph.prototype.importSnapshot;
  const { out, err } = await inSqliteNode(async ({ source, node, marker }) => {
    for (const ns of ["a", "b", "c"]) await seed(source, ns);
    await seed(source, "gone", true);
    const stopped = vi.spyOn(SelfGraph.prototype, "importSnapshot").mockImplementation(async function (
      this: SelfGraph,
      rows,
    ) {
      const written = await real.call(this, rows);
      if (this.namespace === "b") throw new Error("stopped");
      return written;
    });
    try {
      expect(await main(["migrate"])).toBe(1);
    } finally {
      stopped.mockRestore();
    }
    expect([await held(node, ["a", "b", "c"]), existsSync(marker)]).toEqual([[], false]);
    expect(await main(["migrate"])).toBe(0);
    expect([await held(node, ["a", "b", "c"]), existsSync(marker)]).toEqual([["a", "b", "c"], true]);
  });
  expect((JSON.parse(out) as { namespaces: { namespace: string }[] }).namespaces.map((n) => n.namespace)).toEqual([
    "a",
    "b",
    "c",
  ]);
  expect(err.split("\n").filter((line) => line.startsWith("note:"))).toEqual([
    "note: namespace 'gone' holds only deletion records, so migrate skips it",
    "note: namespace 'gone' holds only deletion records, so migrate skips it",
  ]);
});

it.skipIf(sqlite === undefined)("copies into the store the settings name and only the given namespace", async () => {
  const real = SelfGraph.prototype.importSnapshot;
  const { out, err } = await inSqliteNode(async ({ source, node, marker }) => {
    for (const ns of ["a", "b", "c"]) await seed(source, ns);
    const server = join(dir, "server.sqlite");
    await seed(server, "keep");
    const store = ["--store", "sqlite", "--uri", server];
    const stopped = vi.spyOn(SelfGraph.prototype, "importSnapshot").mockImplementation(async function (
      this: SelfGraph,
      rows,
    ) {
      const written = await real.call(this, rows);
      if (this.namespace === "b") throw new Error("stopped");
      return written;
    });
    try {
      expect(await main([...store, "migrate", "--from", source])).toBe(1);
    } finally {
      stopped.mockRestore();
    }
    expect(await held(server, ["a", "b", "c", "keep"])).toEqual(["keep"]);
    expect(await main([...store, "--namespace", "b", "migrate", "--from", source])).toBe(0);
    expect(await main([...store, "--namespace", "b", "migrate", "--from", source])).toBe(2);
    Object.assign(process.env, { SELFGRAPH_STORE: "sqlite", SELFGRAPH_NAMESPACE: "zz" });
    expect(await main(["--uri", server, "migrate", "--from", source])).toBe(2);
    expect(await main(["--uri", server, "--namespace", "a", "migrate", "--from", source])).toBe(0);
    expect(await held(server, ["a", "b", "c", "keep"])).toEqual(["a", "b", "keep"]);
    expect([existsSync(node), existsSync(marker)]).toEqual([false, false]);
    expect(await main(["migrate", "--from", source, "--to", join(dir, "x.sqlite")])).toBe(2);
  });
  const copied = out
    .trim()
    .split(/\n(?=\{)/)
    .map((text) => JSON.parse(text) as { to: string; namespaces: { namespace: string }[] });
  expect(copied.map((c) => [c.to, c.namespaces.map((n) => n.namespace)])).toEqual([
    [join(dir, "server.sqlite"), ["b"]],
    [join(dir, "server.sqlite"), ["a"]],
  ]);
  expect(err).toContain(
    `cannot migrate into '${join(dir, "server.sqlite")}': it already holds data in 'b'; drop each there`,
  );
  expect(err).toContain("the graph to migrate has no namespace 'zz'; it holds 'a', 'b', 'c'");
  expect(err).toMatch(
    /^error\[invalid_argument\]: cannot pass both --store and --to to migrate; --store copies into the store it names and --to into a file, so drop one$/m,
  );
});
