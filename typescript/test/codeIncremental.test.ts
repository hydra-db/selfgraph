import { mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { watchCode } from "../src/cli.js";
import * as files from "../src/code/files.js";
import { available } from "../src/code/parse.js";
import type { CodeIndexResult } from "../src/index.js";
import { epochMicros } from "../src/internal/time.js";
import { callTool, close, configure } from "../src/mcp.js";
import { DEFAULT_SETTINGS } from "../src/runtime.js";
import { buildCli, cliError, freshGraphs, KUZU_SPEC, runCli, tempDir, tempKuzu, uniqueNs } from "./helpers.js";

const FIXTURE = fileURLToPath(new URL("../../tests/fixtures/code", import.meta.url));

/**
 * Write a small source tree.
 *
 * @param root (string): the root directory.
 * @param files (Record<string, string>): each relative path with its text.
 * @return (string): the root.
 */
function tree(root: string, files: Record<string, string>): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/**
 * Map each file a code index changed to its status.
 *
 * @param result (CodeIndexResult): the result.
 * @return (Record<string, string>): each path that is not unchanged, with its status.
 */
function statuses(result: CodeIndexResult): Record<string, string> {
  return Object.fromEntries(result.files.filter((f) => f.status !== "unchanged").map((f) => [f.path, f.status]));
}

describe.skipIf(!available("python"))("incremental code index", () => {
  const open = freshGraphs(KUZU_SPEC, "code_incremental");
  const dir = tempDir("sg-code-incremental-");
  const uri = tempKuzu("sg-code-mcp-");
  afterAll(close);
  beforeAll(buildCli);

  it("writes nothing on a second run over unchanged files", async () => {
    const g = open();
    await g.code.index(FIXTURE);
    const since = (await g.relations.list({ limit: 1000 })).items
      .map((r) => r.created_at)
      .reduce((a, b) => (epochMicros(b) > epochMicros(a) ? b : a));
    const again = await g.code.index(FIXTURE);
    expect([statuses(again), again.files.length > 0]).toEqual([{}, true]);
    const diff = await g.diff(since);
    expect([diff.entities_created, diff.relations_added, diff.relations_retired, diff.relations_revised]).toEqual([
      [],
      [],
      [],
      [],
    ]);
  });

  it("retires what an edited, renamed, or deleted file no longer contains", async () => {
    const root = tree(join(dir, "edit"), {
      "a.py": "def old():\n    pass\n",
      "b.py": "def keep():\n    pass\n",
      "c.py": "X = 1\n",
    });
    const g = open();
    await g.code.index(root);
    writeFileSync(join(root, "a.py"), "def new():\n    pass\n");
    renameSync(join(root, "b.py"), join(root, "d.py"));
    rmSync(join(root, "c.py"));
    const result = await g.code.index(root);
    expect(statuses(result)).toEqual({ "a.py": "updated", "b.py": "removed", "c.py": "removed", "d.py": "added" });
    const removed = Object.fromEntries(
      result.files.filter((f) => f.status === "removed").map((f) => [f.path, f.source_diff?.retired.length]),
    );
    expect(removed).toEqual({ "b.py": 1, "c.py": 0 });
    const contains = (await g.relations.list({ type: "CONTAINS", limit: 100 })).items.map((r) => r.to_entity);
    expect(contains.sort()).toEqual(["function:a.py:new", "function:d.py:keep"]);
    const old = (await g.relations.list({ to_entity: "function:a.py:old", include_invalidated: true })).items;
    expect(old.map((r) => r.invalidated_at !== null)).toEqual([true]);
    const hits = (await g.search("old keep", { kinds: ["entity"] })).hits.map((h) => h.id);
    expect(hits).toEqual(["function:d.py:keep"]);
    rmSync(join(root, "d.py"));
    const kept = await g.code.index(root, { remove_missing: false });
    expect(statuses(kept)).toEqual({});
    expect((await g.relations.list({ to_entity: "function:d.py:keep" })).items).toHaveLength(1);
    await expect(g.code.index(root, { remove_missing: "no" as never })).rejects.toThrow(
      "remove_missing must be a boolean",
    );
  });

  it("warns once per file that retired relations and totals the run", async () => {
    const root = tree(join(dir, "retired"), {
      "a.py": "def f():\n    pass\n\n\ndef g():\n    f()\n\n\ndef h():\n    g()\n",
      "b.py": "def b():\n    pass\n",
    });
    const g = open();
    await g.code.index(root);
    writeFileSync(join(root, "a.py"), "def h():\n    pass\n");
    rmSync(join(root, "b.py"));
    writeFileSync(join(root, "c.py"), "def c():\n    pass\n");
    const result = await g.code.index(root);
    expect(result.warnings.map((w) => [w.code, w.source_id, w.message])).toEqual([
      [
        "fact_retired_by_source",
        "a.py",
        "6 relations were retired: source a.py no longer states them; its source_diff.retired lists them",
      ],
      [
        "fact_retired_by_source",
        "b.py",
        "1 relation was retired: source b.py was removed; its source_diff.retired lists them",
      ],
    ]);
    expect(result.totals).toEqual({
      files: { added: 1, updated: 1, unchanged: 0, removed: 1 },
      skipped: 0,
      entities: 4,
      relations: 2,
      retired: 7,
    });
  });

  it("rejects a linked watch root before reading its ignore rules", async () => {
    const target = tree(join(dir, "target"), { "outside.py": "x = 1\n" });
    const link = join(dir, "link");
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    const rules = vi.spyOn(files, "ignoreRules");
    try {
      const lines = watchCode(open(), [link], { language: [], ignore: [], watch: true });
      await expect(lines.next()).rejects.toThrow("must be a directory, not a file or a symbolic link");
      expect(rules).not.toHaveBeenCalled();
    } finally {
      rules.mockRestore();
    }
  });

  it("runs the code index command once, watches, and rejects a bad limit", async () => {
    const root = tree(join(dir, "cli"), { "a.py": "def a():\n    pass\n", "b.py": "def b():\n    pass\n" });
    const kuzu = ["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", "cli_code"];
    const env = { env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined } };
    const once = runCli([...kuzu, "code", "index", root, "--language", "python"], env);
    expect([once.code, (once.out as CodeIndexResult).files.map((f) => f.status)]).toEqual([0, ["added", "added"]]);
    const lines = watchCode(open(), [root], { language: [], ignore: [], watch: true, watchInterval: 0.01 });
    try {
      expect([(await lines.next()).value, (await lines.next()).value]).toEqual([
        "added a.py (1 added, 0 kept, 0 retired)",
        "added b.py (1 added, 0 kept, 0 retired)",
      ]);
      writeFileSync(join(root, "a.py"), "def a():\n    pass\n\n\ndef c():\n    pass\n");
      expect((await lines.next()).value).toBe("updated a.py (1 added, 1 kept, 0 retired)");
    } finally {
      await lines.return(undefined);
    }
    const bad = runCli([...kuzu, "code", "index", root, "--limit-files", "x"], env);
    expect([bad.code, bad.err]).toEqual([
      2,
      cliError("invalid_argument", "--limit-files expects an integer, got 'x'", "selfgraph code index", "limit_files"),
    ]);
  });
  it("reads only inside the MCP server's working directory", async () => {
    const root = realpathSync(tree(join(dir, "project"), { "src/a.py": "def a():\n    pass\n" }));
    await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("mcp_code") });
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    try {
      const { result } = await callTool("index_code", { paths: ["src"] });
      expect(result).toMatchObject({
        roots: [join(root, "src")],
        counts: { added: 1, updated: 0, unchanged: 0, removed: 0 },
        changed: [{ path: "a.py", status: "added", entities: 2, relations: 1 }],
      });
      expect(((await callTool("index_code", {})).result as { counts: { removed: number } }).counts.removed).toBe(1);
      for (const outside of ["..", dir, "src/../.."]) {
        const { result: refused, isError } = await callTool("index_code", { paths: [outside] });
        expect([isError, (refused as { error: string }).error]).toEqual([
          true,
          `index_code reads only directories inside the server's working directory; '${outside}' is outside it`,
        ]);
      }
      for (const base of [homedir(), sep]) {
        cwd.mockReturnValue(base);
        const { result: refused } = await callTool("index_code", {});
        expect((refused as { error: string }).error).toContain("which is the home or filesystem root here");
      }
    } finally {
      cwd.mockRestore();
    }
  });
});
