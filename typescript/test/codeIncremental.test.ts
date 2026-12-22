import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { watchCode } from "../src/cli.js";
import { available } from "../src/code/parse.js";
import type { CodeIndexResult } from "../src/index.js";
import { close } from "../src/mcp.js";
import { buildCli, cliError, freshGraphs, KUZU_SPEC, runCli, tempDir } from "./helpers.js";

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

describe.skipIf(!available("python"))("incremental code index", () => {
  const open = freshGraphs(KUZU_SPEC, "code_incremental");
  const dir = tempDir("sg-code-incremental-");
  afterAll(close);
  beforeAll(buildCli);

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
});
