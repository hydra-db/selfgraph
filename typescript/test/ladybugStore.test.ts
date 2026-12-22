import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { KuzuStore, LadybugStore, SelfGraph } from "../src/index.js";
import { storePackage } from "../src/install.js";
import { buildStore, checkSettings, DEFAULT_SETTINGS } from "../src/runtime.js";
import { tempDir } from "./helpers.js";

const ladybug = await import("@ladybugdb/core").then(
  (mod) => mod.default ?? mod,
  () => undefined,
);
const dir = tempDir("selfgraph-ladybug-");
const WRITE = `const lb = require("@ladybugdb/core");
(async () => {
  const db = new lb.Database(process.argv[1]);
  const conn = new lb.Connection(db);
  await conn.query("CREATE NODE TABLE T(id STRING PRIMARY KEY)");
  await conn.close();
  await db.close();
})();`;

/**
 * Run the CLI with stdout and stderr captured.
 *
 * @param argv (string[]): the arguments.
 * @return (Promise<{ code: number; out: string; err: string }>): the exit code and what it wrote.
 */
async function cli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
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
    const code = await main(argv);
    return { code, out: chunks.out.join(""), err: chunks.err.join("") };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

describe.skipIf(ladybug === undefined)("LadybugStore", () => {
  it("is a store name with a per-project default file", async () => {
    const app = join(dir, "app");
    mkdirSync(join(app, ".git"), { recursive: true });
    vi.stubEnv("HOME", dir);
    vi.stubEnv("USERPROFILE", dir);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(app);
    try {
      const store = buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "Ladybug" }));
      const digest = createHash("sha256").update(realpathSync(app)).digest("hex").slice(0, 12);
      expect([store instanceof LadybugStore, (store as unknown as { path: string }).path]).toEqual([
        true,
        join(dir, ".selfgraph", "projects", `app-${digest}.ladybug`),
      ]);
      await store.close?.();
      expect(storePackage({ SELFGRAPH_STORE: "ladybug" })).toBe("@ladybugdb/core");
      vi.stubEnv("SELFGRAPH_URI", join(dir, "cli.lbug"));
      const created = await cli([
        "--store",
        "ladybug",
        "--auth",
        "u:p",
        "entity",
        "create",
        "--name",
        "Ann",
        "--type",
        "Person",
      ]);
      expect(created.code).toBe(0);
      expect(created.err).toContain("warning: --auth is ignored by store ladybug");
      const query = "MATCH (n:N) WHERE n.id = $id RETURN n.id AS id";
      const found = await cli(["--store", "ladybug", "query", query, "--param", "id=person:ann"]);
      expect([found.code, JSON.parse(found.out).rows]).toEqual([0, [{ id: "person:ann" }]]);
    } finally {
      cwd.mockRestore();
      vi.unstubAllEnvs();
      await KuzuStore.closeDatabase(join(dir, "cli.lbug"));
    }
  });

  it("refuses reads once another process wrote a file it opened read-only", async () => {
    const path = join(dir, "read-only.lbug");
    const writer = new SelfGraph(new LadybugStore(path));
    await writer.entities.create("Ann", "Person");
    await writer.close();
    const reader = new SelfGraph(new LadybugStore(path, { read_only: true }));
    try {
      expect((await reader.entities.get("person:ann"))?.name).toBe("Ann");
      const child = spawnSync(process.execPath, ["-e", WRITE, path], { encoding: "utf8" });
      expect(child.status, child.stderr).toBe(0);
      await expect(reader.entities.get("person:ann")).rejects.toMatchObject({
        code: "store_locked",
        message:
          "LadybugDB query failed: another process wrote this LadybugDB database after this process opened it read-only; close every store on it and open it again",
      });
    } finally {
      await reader.close();
    }
  });
});
