import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { KuzuStore, SelfGraph, StoreError } from "../src/index.js";
import { buildStore, DEFAULT_SETTINGS } from "../src/runtime.js";
import { buildCli, holdKuzuLock, runCli } from "./helpers.js";

const root = mkdtempSync(join(tmpdir(), "selfgraph-ts-open-"));
beforeAll(buildCli);
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function failure(call: () => Promise<unknown>): Promise<StoreError> {
  try {
    await call();
  } catch (exc) {
    expect(exc).toBeInstanceOf(StoreError);
    return exc as StoreError;
  }
  throw new Error("the open succeeded");
}

describe("kuzu open failures", () => {
  it("reports a path whose directory cannot be created as invalid_setting on uri", async () => {
    writeFileSync(join(root, "file"), "");
    const path = join(root, "file", "dir", "g.kuzu");
    const error = await failure(async () => new KuzuStore(path));
    expect([error.code, error.field, error.message]).toEqual([
      "invalid_setting",
      "uri",
      `could not open Kuzu database '${path}': cannot create directory '${join(root, "file", "dir")}' (ENOTDIR)`,
    ]);
    const run = runCli(["--store", "kuzu", "--uri", path, "readiness"], {
      env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined },
    });
    expect([run.code, run.err.startsWith(`error[invalid_setting]: ${error.message}\n`)]).toEqual([2, true]);
  });

  it("reports a database another process holds as store_locked, and opens once it is freed", async () => {
    const path = join(root, "lock.kuzu");
    const release = await holdKuzuLock(path);
    try {
      const error = await failure(() => new SelfGraph(new KuzuStore(path)).initialize());
      expect([error.code, error.message]).toEqual([
        "store_locked",
        `could not open Kuzu database '${path}': another process (an MCP server or script) has this Kuzu database open; Kuzu allows one process at a time`,
      ]);
    } finally {
      await release();
    }
    const store = new KuzuStore(path);
    await store.initialize();
    await store.close();
  });

  it("opens a database another process reads read-only, refusing writes, unless read_only is set", async () => {
    const path = join(root, "shared.kuzu");
    const seed = new SelfGraph(new KuzuStore(path));
    await seed.initialize();
    await seed.entities.create("Ann", "Person");
    await seed.close();
    const release = await holdKuzuLock(path, true);
    try {
      const g = new SelfGraph(new KuzuStore(path));
      await g.initialize();
      expect((await g.entities.list()).items.map((e) => e.name)).toEqual(["Ann"]);
      const write = await failure(() => g.entities.create("Bob", "Person"));
      expect([write.code, write.message]).toEqual([
        "read_only_store",
        "Kuzu query failed: this Kuzu database is open read-only and refuses writes",
      ]);
      await g.close();
      const strict = await failure(() => new SelfGraph(new KuzuStore(path, { read_only: false })).initialize());
      expect(strict.code).toBe("store_locked");
    } finally {
      await release();
    }
    const g = new SelfGraph(new KuzuStore(path));
    await g.initialize();
    await g.entities.create("Bob", "Person");
    await g.close();
  });

  it("opens two stores on a path another process reads read-only, not only the first", async () => {
    const path = join(root, "pair.kuzu");
    const seed = new SelfGraph(new KuzuStore(path));
    await seed.initialize();
    await seed.entities.create("Ann", "Person");
    await seed.close();
    const release = await holdKuzuLock(path, true);
    try {
      const graphs = [new SelfGraph(new KuzuStore(path)), new SelfGraph(new KuzuStore(path))];
      await Promise.all(graphs.map((g) => g.initialize()));
      for (const g of graphs) {
        expect((await g.entities.list()).items.map((e) => e.name)).toEqual(["Ann"]);
        await g.close();
      }
    } finally {
      await release();
    }
  });

  it("keeps one Kuzu file per project, read-only for a read-only server once it exists", async () => {
    const home = join(root, "home");
    const app = join(home, "work", "app");
    mkdirSync(join(app, ".git"), { recursive: true });
    mkdirSync(join(app, "src"));
    mkdirSync(join(home, "other"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    const cwd = vi.spyOn(process, "cwd");
    const storePath = (folder: string, read_only: boolean | string | null = null) => {
      cwd.mockReturnValue(folder);
      return buildStore({ ...DEFAULT_SETTINGS, store: "kuzu", read_only }) as unknown as {
        path: string;
        options: object;
      };
    };
    try {
      const digest = createHash("sha256").update(realpathSync(app)).digest("hex").slice(0, 12);
      const expected = join(home, ".selfgraph", "projects", `app-${digest}.kuzu`);
      expect([storePath(app).path, storePath(join(app, "src")).path]).toEqual([expected, expected]);
      const other = storePath(join(home, "other")).path;
      expect([other === expected, basename(other).startsWith("other-")]).toEqual([false, true]);
      expect(storePath(home).path).toBe(join(home, ".selfgraph", "default.kuzu"));
      expect(storePath(app, true).options).toEqual({});
      const fresh = new SelfGraph(new KuzuStore(expected));
      await fresh.initialize();
      expect([existsSync(expected), storePath(app, true).options]).toEqual([true, {}]);
      await fresh.close();
      expect(storePath(app, "1").options).toEqual({ read_only: true });
    } finally {
      cwd.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("reports a read-only open of a path with no database as query_failed, and opens read-write after", async () => {
    const path = join(root, "none.kuzu");
    const error = await failure(() => new SelfGraph(new KuzuStore(path, { read_only: true })).initialize());
    expect([error.code, error.message]).toEqual([
      "query_failed",
      `could not open Kuzu database '${path}': Cannot create an empty database under READ ONLY mode.`,
    ]);
    const store = new KuzuStore(path);
    await store.initialize();
    await store.close();
  });
});
