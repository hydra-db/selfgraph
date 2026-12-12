import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { beforeAll, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";

import { KuzuStore, relationId, SelfGraph, SQLiteStore, ValidationError } from "../src/index.js";
import {
  L_CHUNK,
  L_ENTITY,
  L_EVIDENCE,
  L_MERGE,
  L_SCHEMA,
  L_SOURCE,
  L_SOURCE_VERSION,
  L_TOMBSTONE,
  LABELS,
} from "../src/labels.js";
import { toJsonable } from "../src/output.js";
import { defaultStorePath } from "../src/runtime.js";
import type { SnapshotRow } from "../src/snapshot.js";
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
  for (const label of LABELS) counts[label] = (await g.store.countNodesByNs(label)).get(g.namespace) ?? 0;
  for (const a of LABELS)
    for (const b of LABELS) counts[`${a}->${b}`] = (await g.store.countEdgesByNs(a, b)).get(g.namespace) ?? 0;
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

  it("needs an empty namespace and valid rows", async () => {
    const g = employer();
    await fill(g);
    const rows = await g.exportSnapshot();
    const err = await g.importSnapshot(rows).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect([(err as ValidationError).code, (err as ValidationError).field]).toEqual(["invalid_argument", "namespace"]);
    expect((err as Error).message).toBe(
      `cannot import a snapshot into namespace '${g.namespace}': it already holds data; import into an empty namespace`,
    );
    const bad: [unknown, string][] = [
      [{ rows }, "snapshot must be a list of rows, got object"],
      [[], "snapshot row 0 must be a header with kind 'snapshot' and version 1"],
      [[{ ...rows[0], version: 2 }], "snapshot row 0 must be a header with kind 'snapshot' and version 1"],
      [
        [rows[0], { ...rows[1], label: "Nope" }, { ...END, nodes: 1 }],
        "snapshot row 1 is not a valid node or edge row",
      ],
      [
        [rows[0], { ...rows.at(-2), from_id: null }, { ...END, edges: 1 }],
        "snapshot row 1 is not a valid node or edge row",
      ],
      [[rows[0], { ...END, nodes: true }], CUT],
    ];
    for (const [given, message] of bad) {
      const thrown = await employer()
        .importSnapshot(given as Record<string, unknown>[])
        .catch((e: unknown) => e);
      expect([(thrown as Error).message, (thrown as ValidationError).field]).toEqual([message, "snapshot"]);
    }
  });

  it("drops a populated namespace and leaves the others", async () => {
    const g = employer();
    const kept = employer();
    const since = await fill(g);
    await fill(kept);
    await g.entities.delete("company:globex");
    const held = await stored(g);
    const labels = [L_ENTITY, L_SOURCE, L_SOURCE_VERSION, L_CHUNK, L_EVIDENCE, L_MERGE, L_TOMBSTONE, L_SCHEMA];
    for (const key of [...labels, `${L_ENTITY}->${L_ENTITY}`]) expect(held).toHaveProperty([key]);
    expect((await g.diff(since)).entities_deleted).not.toEqual([]);
    const other = [await kept.exportSnapshot(), await stored(kept)];
    const rows = await g.exportSnapshot();
    const nodes = rows.filter((row) => row.kind === "node").length;
    expect(await g.dropNamespace()).toEqual({ nodes });
    expect(await stored(g)).toEqual({});
    expect((await g.exportSnapshot()).slice(1)).toEqual([END]);
    expect((await g.diff(since)).entities_deleted).toEqual([]);
    expect([await kept.exportSnapshot(), await stored(kept)]).toEqual(other);
    const listed = (await g.namespaces()).map((n) => n.namespace);
    expect(listed.filter((ns) => ns === g.namespace || ns === kept.namespace)).toEqual([kept.namespace]);
    await g.importSnapshot(rows);
    expect(await g.exportSnapshot()).toEqual(rows);
    expect(await g.dropNamespace()).toEqual({ nodes });
    await g.insert.facts({ entities: [ANN, ACME] });
    const { WriteGeneration: tokens, ...after } = await stored(g);
    expect(tokens).toBeGreaterThanOrEqual(1);
    expect(after).toEqual({ [L_ENTITY]: 2, [L_SCHEMA]: 1 });
  });

  it("stores its schema again after another graph drops the namespace", async () => {
    const g = employer();
    await g.insert.facts({ entities: [ANN, ACME] });
    await new SelfGraph(g.store, { namespace: g.namespace }).dropNamespace();
    await g.insert.facts({ entities: [ANN, ACME] });
    const later = new SelfGraph(g.store, { namespace: g.namespace });
    await later.initialize();
    expect(later.schema).toEqual(g.schema);
  });

  it("rejects an edge whose endpoint is not a node row", async () => {
    const g = employer();
    await g.insert.facts({ entities: [ANN, ACME], relations: [worksAt("person:ann", "company:acme", 2020)] });
    const rows = await g.exportSnapshot();
    const kept = rows
      .slice(0, -1)
      .filter((r) => !(r.kind === "node" && (r.props as { id: string }).id === "company:acme"));
    kept.push({ ...rows.at(-1), nodes: (rows.at(-1)!.nodes as number) - 1 });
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

  it("refuses a cut-off snapshot before writing", async () => {
    const g = employer();
    await fill(g);
    const rows = await g.exportSnapshot();
    const back = employer();
    const [nodes, edges] = [rows.at(-1)!.nodes as number, rows.at(-1)!.edges as number];
    const cut: [SnapshotRow[], string][] = [
      [rows.slice(0, -1), CUT],
      [rows.slice(0, 5), CUT],
      [
        [...rows.slice(0, -3), rows.at(-1)!],
        `snapshot end row counts ${nodes} nodes and ${edges} edges, but the snapshot holds ${nodes} nodes and ${edges - 2} edges, so it may be cut off; nothing was written`,
      ],
    ];
    for (const [given, message] of cut) {
      const thrown = await back.importSnapshot(given).catch((e: unknown) => e);
      const { code, field } = thrown as ValidationError;
      expect([(thrown as Error).message, code, field]).toEqual([message, "invalid_argument", "snapshot"]);
    }
    expect((await back.exportSnapshot()).slice(1)).toEqual([END]);
    expect(await back.importSnapshot(rows)).toEqual({ nodes: nodes - 1, edges });
  });
}

await forEachStore("snapshot", suite);

const dir = tempDir("sg-snapshot-cli-");
const cli = (ns: string, args: string[]) =>
  runCli(["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", ns, ...args], {
    env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined },
  });

beforeAll(buildCli);

it("drop-namespace deletes the active namespace", () => {
  const input = join(dir, "drop.json");
  writeFileSync(input, JSON.stringify({ entities: [ANN, ACME], relations: [worksAt("person:ann", "company:acme")] }));
  expect(cli("dropped", ["insert", "facts", input]).code).toBe(0);
  const lines = (cli("dropped", ["export", "snapshot"]).out as string).trim().split("\n");
  const nodes = lines.filter((line) => JSON.parse(line).kind === "node").length;
  expect(cli("dropped", ["drop-namespace", "--yes"]).out).toEqual({ namespace: "dropped", nodes });
  const left = (cli("dropped", ["export", "snapshot"]).out as string).trim().split("\n");
  expect(left.map((line) => JSON.parse(line))).toEqual([{ kind: "snapshot", version: 1, namespace: "dropped" }, END]);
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

it.skipIf(sqlite === undefined)("refuses a node namespace holding only deletion records", async () => {
  const { err } = await inSqliteNode(async ({ source, node, marker }) => {
    await seed(source, "a");
    await seed(node, "a", true);
    expect(await main(["migrate"])).toBe(2);
    expect([await held(node, ["a"]), existsSync(marker)]).toEqual([["a"], false]);
  });
  expect(err).toMatch(
    /^error\[invalid_argument\]: cannot migrate into 'bolt:\/\/127\.0\.0\.1:7687': it already holds data in 'a'; drop each with selfgraph --store hydradb --namespace NAME drop-namespace --yes, or pass --to with a new SQLite file$/m,
  );
});

it.skipIf(sqlite === undefined)("migrates a Kuzu graph with its history into a new SQLite file", async () => {
  const kuzu = join(dir, "migrate.kuzu");
  const target = join(dir, "migrate.sqlite");
  const options = { schema: SINGLE_EMPLOYER, contradiction: "supersede" as const };
  const g = new SelfGraph(new KuzuStore(kuzu), { namespace: "team", ...options });
  const held = await fill(g);
  const before = await view(g, held);
  const other = new SelfGraph(new KuzuStore(kuzu), { namespace: "other" });
  await other.insert.facts({ entities: [ANN, ACME] });
  await other.close();
  await g.close();
  const copied = cli("default", ["migrate", "--from", kuzu, "--to", target]);
  expect(copied.code).toBe(0);
  const out = copied.out as { from: string; to: string; namespaces: { namespace: string; edges: number }[] };
  expect([out.from, out.to]).toEqual([kuzu, target]);
  expect(out.namespaces.map((n) => [n.namespace, n.edges])).toEqual([
    ["other", 0],
    ["team", 4],
  ]);
  const back = new SelfGraph(new SQLiteStore(target), { namespace: "team", ...options });
  expect(await view(back, held)).toEqual(before);
  await back.close();
  const again = cli("default", ["migrate", "--from", kuzu, "--to", target]);
  expect([again.code, again.err.includes(`cannot migrate into '${target}': it already holds data`)]).toEqual([2, true]);
  expect(again.err).toContain("field: to");
  const unset = runCli(["--uri", kuzu, "migrate", "--from", kuzu, "--to", join(dir, "again.sqlite")], {
    env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: kuzu },
  });
  expect([unset.code, (unset.out as { to: string }).to]).toEqual([0, join(dir, "again.sqlite")]);
  const copy = cli("default", ["migrate", "--from", target, "--to", join(dir, "copy.sqlite")]);
  expect((copy.out as { namespaces: { namespace: string; edges: number }[] }).namespaces).toMatchObject([
    { namespace: "other", edges: 0 },
    { namespace: "team", edges: 4 },
  ]);
  const missing = join(dir, "none.kuzu");
  const gone = cli("default", ["migrate", "--from", missing, "--to", join(dir, "fresh.sqlite")]);
  expect([gone.code, gone.err.includes(`there is no Kuzu or SQLite graph at '${missing}'`)]).toEqual([2, true]);
  expect(existsSync(join(dir, "fresh.sqlite"))).toBe(false);
});
