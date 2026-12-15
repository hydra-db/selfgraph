import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { KuzuStore, type LLMClient, SelfGraph, SQLiteStore, TransientError } from "../src/index.js";
import { storePackage } from "../src/install.js";
import { sleep } from "../src/internal/time.js";
import { writeGeneration } from "../src/ops.js";
import { buildStore, checkSettings, DEFAULT_SETTINGS, defaultStorePath } from "../src/runtime.js";
import { LocalHydraDBStore } from "../src/stores/localHydradb.js";
import { tempDir } from "./helpers.js";

const sqlite = process.getBuiltinModule?.("node:sqlite") as typeof import("node:sqlite") | undefined;
const dir = tempDir("selfgraph-sqlite-");

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const SQL_PROCESS = `
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const { createInterface } = await import("node:readline");
const db = new DatabaseSync(process.argv[1]);
for await (const line of createInterface({ input: process.stdin })) {
  db.exec(line);
  console.log("ok");
}
`;

/**
 * Open a SQLite file in another process that runs each statement it is sent, as another writer would.
 *
 * @param path (string): the database file.
 * @return ({ sql, end }): sql runs statements there one at a time, end closes that process.
 */
function otherProcess(path: string) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", SQL_PROCESS, path], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return {
    async sql(...statements: string[]): Promise<void> {
      for (const statement of statements) {
        child.stdin.write(`${statement}\n`);
        expect((await lines.next()).value).toBe("ok");
      }
    },
    async end(): Promise<void> {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.stdin.end();
      await exited;
    },
  };
}

it("raises missing_package on a Node older than 22.13", () => {
  vi.stubGlobal("process", { ...process, versions: { ...process.versions, node: "22.12.0" } });
  expect(() => new SQLiteStore(":memory:")).toThrow(
    expect.objectContaining({
      code: "missing_package",
      message:
        "SQLiteStore needs node:sqlite, built into Node 22.13 and later; upgrade Node to use it, " +
        'or pass store: "kuzu" (or SELFGRAPH_STORE=kuzu)',
    }),
  );
});

it("does not make a home folder that is a git repo every folder's project", () => {
  const home = join(dir, "dotfiles");
  mkdirSync(join(home, ".git"), { recursive: true });
  mkdirSync(join(home, "notes", "a"), { recursive: true });
  mkdirSync(join(home, "client"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  const cwd = vi.spyOn(process, "cwd");
  const defaultIn = (folder: string) => {
    cwd.mockReturnValue(folder);
    return defaultStorePath("sqlite");
  };
  try {
    const projects = join(home, ".selfgraph", "projects");
    const [notes, client] = [defaultIn(join(home, "notes", "a")), defaultIn(join(home, "client"))];
    expect([dirname(notes), dirname(client)]).toEqual([projects, projects]);
    expect([basename(notes).startsWith("a-"), basename(client).startsWith("client-")]).toEqual([true, true]);
    expect(defaultIn(home)).toBe(join(home, ".selfgraph", "default.sqlite"));
  } finally {
    cwd.mockRestore();
    vi.unstubAllEnvs();
  }
});

describe.skipIf(sqlite === undefined)("SQLiteStore", () => {
  it("reads the write generation through the label index", async () => {
    const store = new SQLiteStore(":memory:");
    const g = new SelfGraph(store, { namespace: "sq" });
    await g.initialize();
    await g.insert.facts({ entities: [{ name: "Ann", type: "Person" }] });
    const seen = await recorded(store, async () => {
      expect(await writeGeneration(store, "sq")).not.toBeNull();
    });
    const reads = seen.filter(([, params]) => params.includes("WriteGeneration"));
    expect(reads).toHaveLength(1);
    const [sql, params] = reads[0];
    const plan = (store as unknown as RawSqlite).db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...params)
      .map((row) => row.detail)
      .join(" ");
    expect(plan).toContain("INDEX nodes_label");
    await g.close();
  });

  it("reads through the endpoint indexes, not the whole namespace", async () => {
    const store = new SQLiteStore(":memory:");
    const g = new SelfGraph(store, { namespace: "sq" });
    await g.initialize();
    await g.insert.facts({
      entities: [
        { name: "A", type: "T", id: "t:a" },
        { name: "B", type: "T", id: "t:b" },
      ],
      relations: [{ id: "relation:ab", from_entity: "t:a", type: "KNOWS", to_entity: "t:b" }],
    });
    const seen = await recorded(store, async () => {
      for (const filters of [{ from_id: "t:a" }, { to_id: "t:b" }, { from_in: ["t:a"] }, { to_in: ["t:b"] }]) {
        expect((await store.matchEdges("sq", { from_label: "Entity", ...filters })).length).toBeGreaterThan(0);
      }
    });
    const reads = seen.filter(([sql]) => sql.includes("FROM edges r JOIN nodes a"));
    expect(reads).toHaveLength(4);
    for (const [sql, params] of reads) {
      const plan = (store as unknown as RawSqlite).db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...params)
        .map((row) => row.detail)
        .join(" ");
      expect([sql, plan]).toEqual([sql, expect.stringMatching(/INDEX edges_(from|to) /)]);
    }
    await g.close();
  });

  it("is a store name with a per-project default file", async () => {
    const app = join(dir, "app");
    mkdirSync(join(app, ".git"), { recursive: true });
    vi.stubEnv("HOME", dir);
    vi.stubEnv("USERPROFILE", dir);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(app);
    const chunks: Record<"out" | "err", string[]> = { out: [], err: [] };
    const capture =
      (key: "out" | "err") =>
      (chunk: unknown, ...rest: unknown[]) => {
        chunks[key].push(String(chunk));
        (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
        return true;
      };
    const out = vi.spyOn(process.stdout, "write").mockImplementation(capture("out"));
    const err = vi.spyOn(process.stderr, "write").mockImplementation(capture("err"));
    try {
      const store = buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "SQLite" })) as SQLiteStore;
      const digest = createHash("sha256").update(realpathSync(app)).digest("hex").slice(0, 12);
      expect([store instanceof SQLiteStore, store.path]).toEqual([
        true,
        join(dir, ".selfgraph", "projects", `app-${digest}.sqlite`),
      ]);
      await store.close();
      expect(storePackage({ SELFGRAPH_STORE: "sqlite" })).toBeNull();
      vi.stubEnv("SELFGRAPH_STORE", "sqlite");
      vi.stubEnv("SELFGRAPH_URI", join(dir, "cli.sqlite"));
      expect(await main(["--auth", "u:p", "entity", "create", "--name", "Ann", "--type", "Person"])).toBe(0);
      expect(chunks.err.join("")).toContain("warning: --auth is ignored by store sqlite");
      chunks.out.length = 0;
      expect(await main(["--store", "sqlite", "entity", "get", "person:ann"])).toBe(0);
      expect(JSON.parse(chunks.out.join("")).id).toBe("person:ann");
      expect(await main(["query", "MATCH (n) RETURN n"])).toBe(1);
      expect(chunks.err.join("")).toContain("error[unsupported_read]: the sqlite store cannot run Cypher");
    } finally {
      out.mockRestore();
      err.mockRestore();
      cwd.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("keeps the project's SQLite file and refuses while only its Kuzu file exists", async () => {
    const home = join(dir, "left");
    const app = join(home, "app");
    mkdirSync(join(app, ".git"), { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("SELFGRAPH_STORE", undefined);
    vi.stubEnv("SELFGRAPH_URI", undefined);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(app);
    const chunks: Record<"out" | "err", string[]> = { out: [], err: [] };
    const capture =
      (key: "out" | "err") =>
      (chunk: unknown, ...rest: unknown[]) => {
        chunks[key].push(String(chunk));
        (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
        return true;
      };
    const out = vi.spyOn(process.stdout, "write").mockImplementation(capture("out"));
    const err = vi.spyOn(process.stderr, "write").mockImplementation(capture("err"));
    try {
      const [kuzu, path] = [defaultStorePath(), defaultStorePath("sqlite")];
      expect(await main(["--store", "kuzu", "entity", "create", "--name", "Ann", "--type", "Person"])).toBe(0);
      chunks.err.length = 0;
      expect(await main(["entity", "get", "person:ann"])).toBe(2);
      expect(chunks.err.join("").split("\n")[0]).toBe(
        "error[store_migration_required]: no store is set, so SelfGraph now uses HydraDB, but this project's graph " +
          `is in the Kuzu file '${kuzu}'; to copy it into HydraDB run selfgraph migrate, then selfgraph install again ` +
          "for the agents you set up, such as selfgraph install claude; or pass --store kuzu (or SELFGRAPH_STORE=kuzu)",
      );
      expect([chunks.err.join("").includes("field: store"), existsSync(path)]).toEqual([true, false]);
      expect(await main(["migrate", "--to", path])).toBe(0);
      chunks.out.length = 0;
      chunks.err.length = 0;
      expect(await main(["entity", "get", "person:ann"])).toBe(0);
      expect(JSON.parse(chunks.out.join("")).id).toBe("person:ann");
      expect(chunks.err.join("")).toContain(
        `this project's graph is in the SQLite file '${path}', so SelfGraph keeps using it; run selfgraph migrate ` +
          "to copy it into HydraDB, the default store",
      );
      const store = buildStore(DEFAULT_SETTINGS) as SQLiteStore;
      expect([store instanceof SQLiteStore, store.path]).toEqual([true, path]);
      await store.close();
      mkdirSync(defaultStorePath("hydradb"), { recursive: true });
      writeFileSync(join(defaultStorePath("hydradb"), "migrated"), path);
      const local = buildStore(DEFAULT_SETTINGS) as LocalHydraDBStore;
      expect(local).toBeInstanceOf(LocalHydraDBStore);
      await local.close();
    } finally {
      out.mockRestore();
      err.mockRestore();
      cwd.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("finds the shared Kuzu file of earlier releases from any project", async () => {
    const home = join(dir, "shared");
    const app = join(home, "app");
    mkdirSync(join(app, ".git"), { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("SELFGRAPH_STORE", undefined);
    vi.stubEnv("SELFGRAPH_URI", undefined);
    const shared = join(home, ".selfgraph", "default.kuzu");
    const chunks: Record<"out" | "err", string[]> = { out: [], err: [] };
    const capture =
      (key: "out" | "err") =>
      (chunk: unknown, ...rest: unknown[]) => {
        chunks[key].push(String(chunk));
        (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
        return true;
      };
    const out = vi.spyOn(process.stdout, "write").mockImplementation(capture("out"));
    const err = vi.spyOn(process.stderr, "write").mockImplementation(capture("err"));
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(app);
    const reset = () => {
      chunks.out.length = 0;
      chunks.err.length = 0;
    };
    try {
      const create = ["--store", "kuzu", "--uri", shared, "entity", "create", "--name", "Ann", "--type", "Person"];
      expect(await main(create)).toBe(0);
      reset();
      expect(await main(["entity", "get", "person:ann"])).toBe(2);
      expect(chunks.err.join("")).toContain(
        "error[store_migration_required]: no store is set, so SelfGraph now uses HydraDB, but this project's graph " +
          `is in the Kuzu file '${shared}'; to copy it into HydraDB run selfgraph migrate`,
      );
      expect(existsSync(defaultStorePath("hydradb"))).toBe(false);
      reset();
      expect(await main(["--store", "kuzu", "entity", "get", "person:ann"])).toBe(0);
      expect(JSON.parse(chunks.out.join("")).id).toBe("person:ann");
      expect(chunks.err.join("")).toContain(`this project has no Kuzu file, so SelfGraph opens '${shared}'`);
      expect(existsSync(defaultStorePath())).toBe(false);
      reset();
      expect(await main(["migrate", "--to", join(home, "out.sqlite")])).toBe(0);
      expect(JSON.parse(chunks.out.join("")).from).toBe(shared);
    } finally {
      out.mockRestore();
      err.mockRestore();
      cwd.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("keeps a project that started on its node there when its SQLite file appears", async () => {
    const home = join(dir, "node");
    const app = join(home, "app");
    mkdirSync(join(app, ".git"), { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("SELFGRAPH_STORE", undefined);
    vi.stubEnv("SELFGRAPH_URI", undefined);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(app);
    const chunks: Record<"out" | "err", string[]> = { out: [], err: [] };
    const capture =
      (key: "out" | "err") =>
      (chunk: unknown, ...rest: unknown[]) => {
        chunks[key].push(String(chunk));
        (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
        return true;
      };
    const out = vi.spyOn(process.stdout, "write").mockImplementation(capture("out"));
    const err = vi.spyOn(process.stderr, "write").mockImplementation(capture("err"));
    vi.resetModules();
    vi.doMock("../src/stores/localHydradb.js", async () => {
      const { SQLiteStore: FileStore } = await import("../src/stores/sqlite.js");
      return {
        LocalHydraDBStore: class extends FileStore {
          constructor(folder: string) {
            super(join(folder, "node.sqlite"));
          }
        },
      };
    });
    try {
      const fresh = await import("../src/cli.js");
      expect(await fresh.main(["entity", "create", "--name", "Ann", "--type", "Person"])).toBe(0);
      expect(existsSync(join(defaultStorePath("hydradb"), "migrated"))).toBe(true);
      expect(await fresh.main(["--store", "sqlite", "entity", "create", "--name", "Zed", "--type", "Person"])).toBe(0);
      expect(existsSync(defaultStorePath("sqlite"))).toBe(true);
      chunks.out.length = 0;
      chunks.err.length = 0;
      expect(await fresh.main(["entity", "get", "person:ann"])).toBe(0);
      expect([JSON.parse(chunks.out.join("")).id, chunks.err.join("").includes("keeps using it")]).toEqual([
        "person:ann",
        false,
      ]);
    } finally {
      vi.doUnmock("../src/stores/localHydradb.js");
      vi.resetModules();
      out.mockRestore();
      err.mockRestore();
      cwd.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("opens the node of a project started with --store hydradb beside the shared Kuzu file", async () => {
    const home = join(dir, "beside");
    const shared = join(home, ".selfgraph", "default.kuzu");
    for (const name of ["app", "new"]) mkdirSync(join(home, name, ".git"), { recursive: true });
    mkdirSync(join(home, ".selfgraph"));
    writeFileSync(shared, "");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("SELFGRAPH_STORE", undefined);
    vi.stubEnv("SELFGRAPH_URI", undefined);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(join(home, "app"));
    const chunks: Record<"out" | "err", string[]> = { out: [], err: [] };
    const capture =
      (key: "out" | "err") =>
      (chunk: unknown, ...rest: unknown[]) => {
        chunks[key].push(String(chunk));
        (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
        return true;
      };
    const out = vi.spyOn(process.stdout, "write").mockImplementation(capture("out"));
    const err = vi.spyOn(process.stderr, "write").mockImplementation(capture("err"));
    const reset = () => {
      chunks.out.length = 0;
      chunks.err.length = 0;
    };
    vi.resetModules();
    vi.doMock("../src/stores/localHydradb.js", async () => {
      const { SQLiteStore: FileStore } = await import("../src/stores/sqlite.js");
      return {
        LocalHydraDBStore: class extends FileStore {
          constructor(folder: string) {
            super(join(folder, "node.sqlite"));
          }
        },
      };
    });
    try {
      const fresh = await import("../src/cli.js");
      expect(await fresh.main(["entity", "get", "person:ann"])).toBe(2);
      expect(chunks.err.join("")).toContain(
        "error[store_migration_required]: no store is set, so SelfGraph now uses HydraDB, but this project's graph " +
          `is in the Kuzu file '${shared}'; to copy it into HydraDB run selfgraph migrate, then selfgraph install ` +
          "again for the agents you set up, such as selfgraph install claude; or pass --store kuzu (or " +
          "SELFGRAPH_STORE=kuzu); it is the file every project shared in earlier releases, so migrate copies all of " +
          "it into this project, or pass --store hydradb (or SELFGRAPH_STORE=hydradb) to start this project empty\n",
      );
      expect(await fresh.main(["--store", "hydradb", "entity", "create", "--name", "Ann", "--type", "Person"])).toBe(0);
      reset();
      expect(await fresh.main(["entity", "get", "person:ann"])).toBe(0);
      expect(JSON.parse(chunks.out.join("")).id).toBe("person:ann");
      cwd.mockReturnValue(join(home, "new"));
      reset();
      expect(await fresh.main(["entity", "get", "person:ann"])).toBe(2);
      expect(chunks.err.join("")).toContain("error[store_migration_required]");
    } finally {
      vi.doUnmock("../src/stores/localHydradb.js");
      vi.resetModules();
      out.mockRestore();
      err.mockRestore();
      cwd.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("init names the project's SQLite file and warns that --database is ignored", async () => {
    const home = join(dir, "init");
    const app = join(home, "app");
    mkdirSync(join(app, ".git"), { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    for (const key of ["SELFGRAPH_STORE", "SELFGRAPH_URI", "SELFGRAPH_DATABASE", "SELFGRAPH_NAMESPACE"])
      vi.stubEnv(key, undefined);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(app);
    const chunks: Record<"out" | "err", string[]> = { out: [], err: [] };
    const capture =
      (key: "out" | "err") =>
      (chunk: unknown, ...rest: unknown[]) => {
        chunks[key].push(String(chunk));
        (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
        return true;
      };
    const out = vi.spyOn(process.stdout, "write").mockImplementation(capture("out"));
    const err = vi.spyOn(process.stderr, "write").mockImplementation(capture("err"));
    try {
      expect(await main(["--store", "sqlite", "entity", "create", "--name", "Ann", "--type", "Person"])).toBe(0);
      chunks.out.length = 0;
      chunks.err.length = 0;
      expect(await main(["--database", "other", "init"])).toBe(0);
      expect(JSON.parse(chunks.out.join(""))).toEqual({ ok: true, store: "sqlite", namespace: "default" });
      const warned = chunks.err.join("");
      expect([
        warned.startsWith("warning: --database is ignored by store sqlite\n"),
        warned.includes("so SelfGraph keeps using it"),
      ]).toEqual([true, true]);
    } finally {
      out.mockRestore();
      err.mockRestore();
      cwd.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("persists a graph across reopen", async () => {
    const path = join(dir, "graph.sqlite");
    const g = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
    await g.initialize();
    await g.insert.facts({
      entities: [
        { name: "A", type: "T", id: "t:a" },
        { name: "B", type: "T", id: "t:b" },
      ],
      relations: [{ id: "relation:ab", from_entity: "t:a", type: "KNOWS", to_entity: "t:b" }],
    });
    await g.close();
    const again = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
    await again.initialize();
    expect((await again.entities.get("t:a"))?.name).toBe("A");
    expect((await again.relations.get("relation:ab"))?.to_entity).toBe("t:b");
    expect((await again.neighbors("t:a")).relations.map((r) => r.id)).toEqual(["relation:ab"]);
    await again.close();
  });

  it("reads many edge ids at once like one read per id", async () => {
    let seed = 7;
    const pick = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    const store = new SQLiteStore(":memory:");
    const g = new SelfGraph(store, { namespace: "ev" });
    await g.initialize();
    await g.insert.facts({ entities: Array.from({ length: 5 }, (_, i) => ({ type: "Person", name: `P${i}` })) });
    for (let round = 0; round < 4; round++) {
      const relations = Array.from({ length: 6 }, () => ({
        from_entity: `person:p${pick(5)}`,
        type: pick(2) ? "KNOWS" : "LIKES",
        to_entity: `person:p${pick(5)}`,
        properties: { round: pick(2) ? round : 0 },
      }));
      await g.insert.facts({ relations });
    }
    const edges = await store.matchEdges("ev", { from_label: "Entity", limit: 10_000 });
    const ids = [...new Set([...edges.map((e) => e.props.id as string), "relation:missing"])];
    for (let i = ids.length - 1; i > 0; i--) {
      const j = pick(i + 1);
      [ids[i], ids[j]] = [ids[j]!, ids[i]!];
    }
    const perId = await Promise.all(ids.map((id) => store.listEdgeVersions("ev", id)));
    expect(perId.some((versions) => versions.length > 1)).toBe(true);
    expect(await store.edgeVersions("ev", "Entity", "Entity", ids)).toEqual(perId.flat());
    expect(await store.edgeVersions("ev", null, null, ids)).toEqual(perId.flat());
    expect(await store.edgeVersions("ev", "Source", "Entity", ids)).toEqual([]);
    expect(await store.edgeVersions("ev", null, null, [])).toEqual([]);
    expect(await store.edgeVersions("ev", null, null, Array.from({ length: 257 }, String))).toBeNull();
    await g.close();
  });

  it("rolls back a failed transaction and refuses Cypher and server URIs", async () => {
    const store = new SQLiteStore(":memory:");
    await store.initialize();
    await expect(
      store.transaction(async (tx) => {
        await tx.upsertNode("ns", "Entity", "x:y", { id: "x:y", ns: "ns" });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await store.getNode("ns", "Entity", "x:y")).toBeNull();
    await expect(store.runCypher("RETURN 1")).rejects.toMatchObject({ code: "unsupported_read" });
    expect(() => new SQLiteStore("bolt://localhost:7687")).toThrow(
      expect.objectContaining({ code: "invalid_setting", field: "uri" }),
    );
    await store.close();
  });

  it("runs two writes started in the same tick without another writer", async () => {
    const store = new SQLiteStore(join(dir, "same-tick.sqlite"));
    await store.initialize();
    const writes = await Promise.allSettled([
      store.upsertNode("ns", "Entity", "a:1", { id: "a:1", ns: "ns" }),
      store.deleteEdges("ns", "r:1"),
    ]);
    expect(writes.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await store.getNode("ns", "Entity", "a:1")).toMatchObject({ id: "a:1" });
    await store.close();
  });

  it("waits for another writer without blocking the event loop", async () => {
    const path = join(dir, "busy.sqlite");
    const store = new SQLiteStore(path);
    await store.initialize();
    const holder = new sqlite!.DatabaseSync(path);
    holder.exec("BEGIN IMMEDIATE");
    const started = Date.now();
    const writes = Promise.all([
      store.upsertNode("ns", "Entity", "x:y", { id: "x:y", ns: "ns" }),
      store.deleteEdges("ns", "r:1"),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(Date.now() - started).toBeLessThan(1000);
    holder.exec("COMMIT");
    holder.close();
    expect(await writes).toEqual([undefined, 0]);
    expect(await store.getNode("ns", "Entity", "x:y")).toMatchObject({ id: "x:y" });
    await store.close();
  });

  it("opens and reads while another process writes", async () => {
    const path = join(dir, "other-writer.sqlite");
    const g = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
    await g.insert.facts({ entities: [{ type: "Person", name: "Ann" }] });
    await g.close();
    const other = otherProcess(path);
    await other.sql("BEGIN IMMEDIATE");
    const started = Date.now();
    const again = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
    expect((await again.entities.list()).items.map((e) => e.name)).toEqual(["Ann"]);
    expect(Date.now() - started).toBeLessThan(2000);
    await again.close();
    await other.end();
  });

  it("opens a new file while another process creates it and keeps writing", async () => {
    const scratch = new SQLiteStore(join(dir, "schema.sqlite"));
    await scratch.initialize();
    await scratch.close();
    const reader = new sqlite!.DatabaseSync(join(dir, "schema.sqlite"));
    const schema = reader
      .prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL")
      .all()
      .map((row) => String(row.sql));
    reader.close();
    const path = join(dir, "created.sqlite");
    const other = otherProcess(path);
    await other.sql("PRAGMA journal_mode = WAL", "BEGIN IMMEDIATE");
    const g = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
    const listed = g.entities.list();
    await sleep(300);
    await other.sql(...schema, "COMMIT", "BEGIN IMMEDIATE");
    expect((await listed).items).toEqual([]);
    await g.close();
    await other.end();
  });

  it("raises a retryable write_conflict once the wait for a writer runs out", async () => {
    const path = join(dir, "locked.sqlite");
    const store = new SQLiteStore(path);
    await store.initialize();
    const holder = new sqlite!.DatabaseSync(path);
    holder.exec("BEGIN IMMEDIATE");
    vi.useFakeTimers();
    let exc: unknown;
    void store.upsertNode("ns", "Entity", "x:y", { id: "x:y", ns: "ns" }).catch((e: unknown) => {
      exc = e;
    });
    await vi.advanceTimersByTimeAsync(4900);
    expect(exc).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(exc).toBeInstanceOf(TransientError);
    expect(exc).toMatchObject({
      code: "write_conflict",
      message: `SQLite database '${path}' is locked by another writer`,
    });
    expect((exc as TransientError).hint).toMatch(/^A concurrent write conflicted/);
    holder.exec("ROLLBACK");
    holder.close();
    await store.close();
  });

  it("names the file in a write_conflict without repeating the wait", async () => {
    const path = join(dir, "conflict.sqlite");
    const store = new SQLiteStore(path);
    const g = new SelfGraph(store, { namespace: "sq" });
    await g.initialize();
    (store as unknown as { db: { exec(sql: string): void } }).db.exec("PRAGMA busy_timeout = 0");
    const holder = new sqlite!.DatabaseSync(path);
    holder.exec("BEGIN IMMEDIATE");
    const tx = vi.spyOn(store, "transaction");
    const exc = await g.entities.create("Bob", "Person").catch((e: unknown) => e);
    expect(tx).toHaveBeenCalledTimes(1);
    expect(exc).toBeInstanceOf(TransientError);
    expect(exc).toMatchObject({
      code: "write_conflict",
      message: `SQLite database '${path}' is locked by another writer`,
    });
    holder.exec("ROLLBACK");
    holder.close();
    await g.close();
  });

  it("leaves an empty target file empty when a migrate copy fails", async () => {
    const [kuzu, target] = [join(dir, "partial.kuzu"), join(dir, "partial.sqlite")];
    for (const namespace of ["one", "two"]) {
      const g = new SelfGraph(new KuzuStore(kuzu), { namespace });
      await g.insert.facts({ entities: [{ type: "Person", name: "Ann" }] });
      await g.close();
    }
    const ready = new SelfGraph(new SQLiteStore(target));
    await ready.initialize();
    await ready.close();
    const real = SelfGraph.prototype.importSnapshot;
    const copy = vi.spyOn(SelfGraph.prototype, "importSnapshot").mockImplementation(async function (
      this: SelfGraph,
      rows,
    ) {
      if (this.namespace === "two") throw new Error("disk full");
      return real.call(this, rows);
    });
    const quiet = (...rest: unknown[]) => {
      (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
      return true;
    };
    const out = vi.spyOn(process.stdout, "write").mockImplementation(quiet);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(quiet);
    try {
      expect(await main(["migrate", "--from", kuzu, "--to", target])).toBe(1);
      copy.mockRestore();
      const empty = new SelfGraph(new SQLiteStore(target));
      expect(await empty.namespaces()).toEqual([]);
      await empty.close();
      expect(readdirSync(dir).filter((f) => f.startsWith("partial.sqlite"))).toEqual(["partial.sqlite"]);
      expect(await main(["migrate", "--from", kuzu, "--to", target])).toBe(0);
    } finally {
      copy.mockRestore();
      out.mockRestore();
      err.mockRestore();
    }
  });

  it("reads evidence and sources through property indexes", async () => {
    const llm: LLMClient = {
      async generate({ output }) {
        const [field] = Object.keys((output as unknown as { shape: object }).shape);
        if (field !== "entities") return { [field as string]: [] } as never;
        return {
          entities: [
            { type: "Company", name: "Acme" },
            { type: "Person", name: "Ann" },
          ],
        } as never;
      },
    };
    const store = new SQLiteStore(":memory:");
    const g = new SelfGraph(store, { namespace: "sq", llm });
    await g.initialize();
    await g.insert.sync({ a: "Ann works at Acme.", b: "Ann joined Acme." });
    const seen = await recorded(store, async () => {
      await g.insert.sync({ c: "Ann likes Acme." });
      await g.insert.sync({ a: "Ann left Acme." });
    });
    expectIndexed(store, seen);
    await g.close();
  });

  it.skipIf(process.getuid?.() === 0)("reads a read-only file made before the property indexes", async () => {
    const llm: LLMClient = {
      async generate({ output }) {
        const [field] = Object.keys((output as unknown as { shape: object }).shape);
        if (field !== "entities") return { [field as string]: [] } as never;
        return {
          entities: [
            { type: "Company", name: "Acme" },
            { type: "Person", name: "Ann" },
          ],
        } as never;
      },
    };
    const path = join(dir, "readonly.sqlite");
    let g = new SelfGraph(new SQLiteStore(path), { namespace: "sq", llm });
    await g.insert.sync({ a: "Ann works at Acme.", b: "Ann joined Acme." });
    const target = (await g.store.matchNodes("sq", "Evidence"))[0]?.target_id;
    const want = await g.store.matchNodes("sq", "Evidence", { equals: { target_id: target } });
    const entities = (await g.entities.list()).items;
    await g.close();
    const conn = new (sqlite as typeof import("node:sqlite")).DatabaseSync(path);
    conn.exec("DROP INDEX nodes_target_id; DROP INDEX nodes_source_id");
    conn.close();
    const raw = new SQLiteStore(path);
    expect(await raw.matchNodes("sq", "Evidence", { equals: { target_id: target } })).toEqual(want);
    await raw.close();
    chmodSync(path, 0o400);
    try {
      g = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
      expect((await g.entities.list()).items).toEqual(entities);
      expect(await g.store.matchNodes("sq", "Evidence", { equals: { target_id: target } })).toEqual(want);
      expect(await g.store.matchNodes("sq", "Evidence", { any_of: { source_id: [want[0]?.source_id] } })).not.toEqual(
        [],
      );
      await g.close();
    } finally {
      chmodSync(path, 0o600);
    }
  });

  it("finds entities through the entity key table instead of reading every entity", async () => {
    const path = join(dir, "entity-keys.sqlite");
    let g = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
    const people = Array.from({ length: 30 }, (_, i) => ({ type: "Person", name: `Person ${i}` }));
    await g.insert.facts({ entities: [...people, { type: "Person", name: "José Müller", aliases: ["Pepe"] }] });
    const scans: string[] = [];
    const read = g.store.matchNodes.bind(g.store);
    g.store.matchNodes = (ns, label, options) => {
      scans.push(label);
      return read(ns, label, options);
    };
    for (const name of ["pepe", "Jose Muller", "Person 7"]) expect(await g.entities.find(name)).toHaveLength(1);
    expect(scans).not.toContain("Entity");
    await g.entities.update("person:josé-müller", { remove_aliases: ["Pepe"] });
    expect(await g.entities.find("pepe")).toEqual([]);
    await g.entities.delete("person:person-7");
    await g.close();
    const db = new sqlite!.DatabaseSync(path);
    expect(db.prepare("SELECT 1 FROM entity_keys WHERE id = 'person:person-7'").all()).toEqual([]);
    db.exec("DROP TRIGGER nodes_drop_keys; DROP TABLE entity_keys");
    db.close();
    g = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
    expect((await g.entities.find("Jose Muller")).map((m) => m.entity.id)).toEqual(["person:josé-müller"]);
    await g.close();
  });

  it("resolves an alias another writer added without key rows", async () => {
    const path = join(dir, "older-writer.sqlite");
    let g = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
    await g.insert.facts({ entities: [{ name: "Robert Smith", type: "Person" }] });
    await g.close();
    const raw = new sqlite!.DatabaseSync(path);
    raw.exec(`UPDATE nodes SET doc = json_set(doc, '$.aliases', json('["Bobby"]')) WHERE label = 'Entity'`);
    raw.close();
    g = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
    const res = await g.insert.facts({ entities: [{ name: "Bobby", type: "Person" }] });
    expect(res.entities.map((e) => e.id)).toEqual(["person:robert-smith"]);
    expect((await g.entities.find("Bobby")).map((m) => m.entity.id)).toEqual(["person:robert-smith"]);
    await g.close();
  });

  it("refuses writes and keeps reads under the read_only setting", async () => {
    const path = join(dir, "read-only-setting.sqlite");
    let g = SelfGraph.connect({ store: "sqlite", uri: path, namespace: "sq" });
    await g.insert.facts({ entities: [{ type: "Person", name: "Jane Doe" }] });
    await g.close();
    g = SelfGraph.connect({ store: "sqlite", uri: path, namespace: "sq", read_only: true });
    try {
      expect((await g.entities.get("person:jane-doe"))?.name).toBe("Jane Doe");
      await expect(g.insert.facts({ entities: [{ type: "Person", name: "Bob Roe" }] })).rejects.toMatchObject({
        code: "read_only_store",
        message: "SQLite statement failed: this SQLite database is open read-only and refuses writes",
      });
    } finally {
      await g.close();
    }
    g = SelfGraph.connect({ store: "sqlite", uri: path, namespace: "sq" });
    expect(await g.entities.get("person:bob-roe")).toBeNull();
    await g.close();
  });

  it("filters on indexed properties as a full scan does", async () => {
    let seed = 7;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const choice = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)] as T;
    const sample = <T>(items: readonly T[], n: number): T[] =>
      [...items].sort(() => rand() - 0.5).slice(0, Math.min(n, items.length));
    const store = new SQLiteStore(":memory:");
    await store.initialize();
    const pick = ["t1", "t2", "t3", null, 4, "s1", "s2"];
    const nodes: Record<string, Array<Record<string, unknown>>> = {};
    for (const label of ["Evidence", "SourceVersion"]) {
      nodes[label] = [];
      for (let i = 0; i < 300; i++) {
        const props: Record<string, unknown> = { id: `${label}${String(i).padStart(3, "0")}`, ns: "sq" };
        for (const key of ["target_id", "source_id"]) {
          const value = choice([...pick, "absent"]);
          if (value !== "absent") props[key] = value;
        }
        nodes[label].push(props);
      }
      await store.upsertNodes(
        "sq",
        label,
        nodes[label].map((p) => [p.id as string, p]),
      );
    }
    const scan = (label: string, equals: Record<string, unknown>, anyOf: Record<string, unknown[]>) =>
      (nodes[label] ?? [])
        .filter(
          (n) =>
            Object.entries(equals).every(([k, v]) => n[k] === v) &&
            Object.entries(anyOf).every(([k, vs]) => k in n && vs.includes(n[k])),
        )
        .map((n) => n.id);
    const values = pick.filter((v) => v !== null);
    let doomed: unknown[] = [];
    const seen = await recorded(store, async () => {
      for (let round = 0; round < 200; round++) {
        const label = choice(["Evidence", "SourceVersion"]);
        const keys = sample(["target_id", "source_id"], 1 + Math.floor(rand() * 2));
        const equals: Record<string, unknown> = rand() < 0.5 ? { [keys[0] as string]: choice(values) } : {};
        const anyOf = Object.fromEntries(
          keys.filter((k) => !(k in equals)).map((k) => [k, sample(values, Math.floor(rand() * 4))]),
        );
        const limit = choice([2, 5, 1000]);
        const got: unknown[] = [];
        let after: string | undefined;
        for (;;) {
          const page = await store.matchNodes("sq", label, { equals, any_of: anyOf, limit, id_gt: after });
          got.push(...page.map((n) => n.id));
          if (page.length < limit) break;
          after = page.at(-1)?.id as string;
        }
        expect([label, equals, anyOf, got]).toEqual([label, equals, anyOf, scan(label, equals, anyOf)]);
      }
      doomed = scan("Evidence", { target_id: "t2" }, {});
      expect(await store.deleteNodesBy("sq", "Evidence", { target_id: "t2" })).toBe(doomed.length);
    });
    expect(await store.matchNodes("sq", "Evidence", { any_of: { id: doomed } })).toEqual([]);
    expectIndexed(store, seen);
    await store.close();
  });
});

type RawSqlite = {
  execute: (sql: string, params?: readonly unknown[], write?: boolean) => unknown;
  db: { prepare: (sql: string) => { all: (...values: unknown[]) => Array<{ detail: string }> } };
};

async function recorded(store: SQLiteStore, work: () => Promise<void>): Promise<Array<[string, readonly unknown[]]>> {
  const raw = store as unknown as RawSqlite;
  const seen: Array<[string, readonly unknown[]]> = [];
  const execute = raw.execute;
  raw.execute = function (sql, params = [], write = false) {
    seen.push([sql, params]);
    return execute.call(this, sql, params, write);
  };
  try {
    await work();
  } finally {
    raw.execute = execute;
  }
  return seen;
}

function expectIndexed(store: SQLiteStore, seen: Array<[string, readonly unknown[]]>): void {
  const keys = ["$.target_id", "$.source_id"];
  const parts = (sql: string, params: readonly unknown[]) => [...params, ...sql.split("'")];
  const keyed = seen.filter(
    ([sql, params]) => sql.includes("FROM nodes n") && parts(sql, params).some((p) => keys.includes(p as string)),
  );
  expect(keys.every((k) => keyed.some(([sql, params]) => parts(sql, params).includes(k)))).toBe(true);
  for (const [sql, params] of keyed) {
    const plan = (store as unknown as RawSqlite).db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...params)
      .map((row) => row.detail)
      .join(" ");
    expect([sql, plan]).toEqual([sql, expect.stringMatching(/INDEX nodes_(target|source)_id /)]);
  }
}
