import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import * as parse from "../src/code/parse.js";
import type { CodeIndexResult } from "../src/index.js";
import { freshGraphs, KUZU_SPEC, tempDir } from "./helpers.js";

const grammars = vi.hoisted(() => ({ installed: true }));

vi.mock("../src/code/parse.js", async (original) => {
  const real = await original<typeof import("../src/code/parse.js")>();
  return { ...real, available: (language: string) => grammars.installed && real.available(language) };
});

/**
 * Map each file a code index changed to its status.
 *
 * @param result (CodeIndexResult): the result.
 * @return (Record<string, string>): each path that is not unchanged, with its status.
 */
function statuses(result: CodeIndexResult): Record<string, string> {
  return Object.fromEntries(result.files.filter((f) => f.status !== "unchanged").map((f) => [f.path, f.status]));
}

describe.skipIf(!parse.available("python"))("skipped code files", () => {
  const open = freshGraphs(KUZU_SPEC, "code_skip");
  const dir = tempDir("sg-code-skip-");

  it("keeps only a language or grammar skip's index and warns when no grammar is installed", async () => {
    const root = join(dir, "proj");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "a.py"), "def a():\n    b()\n\n\ndef b():\n    pass\n");
    const g = open();
    await g.code.index(root);
    const before = (await g.relations.list({ limit: 100 })).items.length;
    const other = await g.code.index(root, { languages: ["go"] });
    expect(other.skipped.map((s) => [s.path, s.reason])).toEqual([["a.py", "not_selected"]]);
    expect([statuses(other), other.warnings]).toEqual([{}, []]);
    grammars.installed = false;
    try {
      const bare = await g.code.index(root);
      expect(bare.skipped.map((s) => [s.path, s.reason])).toEqual([["a.py", "grammar_missing"]]);
      expect(statuses(bare)).toEqual({});
      expect(bare.warnings.map((w) => [w.code, w.message])).toEqual([
        [
          "grammar_missing",
          'no file was parsed because no grammar is installed for Python; install them with pip install "selfgraph' +
            '[code]" in Python, or npm install web-tree-sitter and the grammar packages of your languages in TypeScript',
        ],
      ]);
    } finally {
      grammars.installed = true;
    }
    expect([(await g.relations.list({ limit: 100 })).items.length, before > 0]).toEqual([before, true]);
    rmSync(join(root, "a.py"));
    expect(statuses(await g.code.index(root))).toEqual({ "a.py": "removed" });
    writeFileSync(join(root, "b.py"), "def b():\n    c()\n\n\ndef c():\n    pass\n");
    writeFileSync(join(root, "d.py"), "def d():\n    pass\n");
    await g.code.index(root);
    writeFileSync(join(root, "b.py"), `def e():\n    pass\n${"#".repeat(200)}`);
    writeFileSync(join(root, "d.py"), Buffer.from([0, 1, 2]));
    const changed = await g.code.index(root, { limits: { file_bytes: 100 } });
    expect(changed.skipped.map((s) => [s.path, s.reason]).sort()).toEqual([
      ["b.py", "too_large"],
      ["d.py", "binary"],
    ]);
    expect(statuses(changed)).toEqual({ "b.py": "removed", "d.py": "removed" });
    expect((await g.relations.list({ limit: 100 })).items).toEqual([]);
  });
});
