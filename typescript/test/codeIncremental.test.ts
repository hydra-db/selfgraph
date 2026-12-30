import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import type { GraphAccess } from "../src/access.js";
import { watchCode } from "../src/cli.js";
import * as files from "../src/code/files.js";
import { available } from "../src/code/parse.js";
import { type CodeIndexResult, KuzuStore, SelfGraph } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { currentVersions } from "../src/ops.js";
import * as provenance from "../src/provenance.js";
import { DEFAULT_SETTINGS } from "../src/runtime.js";
import { freshGraphs, KUZU_SPEC, tempDir, tempKuzu, uniqueNs } from "./helpers.js";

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

/**
 * List the endpoints of the current relations of a type.
 *
 * @param g (SelfGraph): the graph.
 * @param type (string): the relation type.
 * @return (Promise<string[]>): each relation as "from -> to", sorted.
 */
async function current(g: SelfGraph, type: string): Promise<string[]> {
  const { items } = await g.relations.list({ type, limit: 100 });
  return items.map((r) => `${r.from_entity} -> ${r.to_entity}`).sort();
}

describe.skipIf(!available("python"))("incremental code index", () => {
  const open = freshGraphs(KUZU_SPEC, "code_incremental");
  const dir = tempDir("sg-code-incremental-");
  const uri = tempKuzu("sg-code-mcp-");
  afterAll(close);

  for (const point of ["recordSource", "linkVersion"] as const) {
    const path = tempKuzu("sg-code-retry-");
    it(`retries an unlinked version after interruption at ${point}`, async () => {
      const root = tree(join(dir, point), { "a.py": "def twice(x):\n    return x * 2\n" });
      const error = new Error("interrupted index");
      const record = provenance.recordSource;
      const spy =
        point === "recordSource"
          ? vi.spyOn(provenance, point).mockImplementationOnce(async (...args) => {
              await record(...args);
              throw error;
            })
          : vi.spyOn(provenance, point).mockRejectedValueOnce(error);
      try {
        await using graph = new SelfGraph(new KuzuStore(path));
        await expect(graph.code.index(root)).rejects.toThrow("interrupted index");
      } finally {
        spy.mockRestore();
      }

      await using graph = new SelfGraph(new KuzuStore(path));
      const { graph: access } = graph.code as unknown as { graph: GraphAccess };
      const linked = () => access.read((store, ns) => currentVersions(store, ns, "a.py"));
      expect(await linked()).toEqual([]);
      tree(root, { "b.py": "def other():\n    pass\n" });
      const retry = await graph.code.index(root);
      expect(statuses(retry)).toEqual({ "a.py": "added", "b.py": "added" });
      expect(await linked()).toEqual([retry.files[0]!.source_version]);
      const source = await graph.sources.get("a.py");
      expect([source?.versions.length, source?.entities, source?.relations]).toEqual([1, 2, 1]);
      expect((await graph.code.index(root)).files.map((f) => f.status)).toEqual(["unchanged", "unchanged"]);
    });
  }

  const interrupted = tempKuzu("sg-code-deleted-");
  it("retires a file deleted after an interrupted index", async () => {
    const root = tree(join(dir, "interrupted"), { "b.py": "def other():\n    pass\n" });
    const error = new Error("interrupted index");
    const record = provenance.recordSource;
    {
      await using graph = new SelfGraph(new KuzuStore(interrupted));
      await graph.code.index(root);
    }

    for (const name of ["b.py", "a.py"]) {
      tree(root, { [name]: "def twice(x):\n    return x * 2\n" });
      const spy =
        name === "b.py"
          ? vi.spyOn(provenance, "recordSource").mockImplementationOnce(async (...args) => {
              await record(...args);
              throw error;
            })
          : vi.spyOn(provenance, "linkVersion").mockRejectedValueOnce(error);
      try {
        await using graph = new SelfGraph(new KuzuStore(interrupted));
        await expect(graph.code.index(root)).rejects.toThrow("interrupted index");
      } finally {
        spy.mockRestore();
      }

      rmSync(join(root, name));
      await using graph = new SelfGraph(new KuzuStore(interrupted));
      const relations = async () => (await graph.relations.list({ from_entity: `file:${name}` })).items;
      expect(await relations()).toHaveLength(1);
      expect(statuses(await graph.code.index(root))).toEqual({ [name]: "removed" });
      expect(await relations()).toEqual([]);
      expect(statuses(await graph.code.index(root))).toEqual({});
    }

    await using graph = new SelfGraph(new KuzuStore(interrupted));
    const spy = vi.spyOn(provenance, "linkVersion").mockRejectedValueOnce(error);
    try {
      const stopped = await graph.insert.sync({ "note.md": "Ann works at Acme." });
      expect(stopped.sources.map((s) => s.status)).toEqual(["failed"]);
    } finally {
      spy.mockRestore();
    }
    const emptied = await graph.insert.sync({ "note.md": "" });
    expect(emptied.sources.map((s) => [s.source_id, s.status])).toEqual([["note.md", "removed"]]);
  });

  it.each([true, false])("retires the old path of a case-only rename with remove_missing %s", async (removeMissing) => {
    const root = tree(join(dir, `case-${removeMissing}`), {
      "Util.py": "def audit():\n    pass\n\n\ndef helper():\n    audit()\n",
    });
    const g = open();
    await g.code.index(root);
    expect(await current(g, "CALLS")).toEqual(["function:util.py:helper -> function:util.py:audit"]);
    renameSync(join(root, "Util.py"), join(root, "util.py"));
    writeFileSync(join(root, "util.py"), "def audit():\n    pass\n\n\ndef helper():\n    pass\n");
    const renamed = await g.code.index(root, { remove_missing: removeMissing });
    expect(statuses(renamed)).toEqual({ "Util.py": "removed", "util.py": "added" });
    expect(await current(g, "CALLS")).toEqual([]);
    expect(await current(g, "CONTAINS")).toHaveLength(2);
    expect(statuses(await g.code.index(root))).toEqual({});
  });

  it("skips a file with merge conflict markers and keeps its last index", async () => {
    const root = tree(join(dir, "conflict"), { "a.py": "def f():\n    return 1\n" });
    const g = open();
    await g.code.index(root);
    const conflict = "<<<<<<< HEAD\ndef f():\n    return 1\n=======\ndef f():\n    return 2\n>>>>>>> other\n";
    writeFileSync(join(root, "a.py"), `x = 1\n${conflict}`);
    const result = await g.code.index(root);
    const skip = ["a.py", "merge_conflict", "line 2 starts a merge conflict; resolve it and index again"];
    expect([result.skipped.map((s) => [s.path, s.reason, s.message]), statuses(result), result.notices]).toEqual([
      [skip],
      {},
      [],
    ]);
    expect(await current(g, "CONTAINS")).toEqual(["file:a.py -> function:a.py:f"]);
  });

  it("keeps the ids of a conflicted file from a path that differs only in case", async (ctx) => {
    const root = tree(join(dir, "twin"), { "Util.py": "def f():\n    return 1\n" });
    if (existsSync(join(root, "util.py"))) ctx.skip();
    writeFileSync(join(root, "util.py"), "def f():\n    return 2\n");
    const g = open();
    await g.code.index(root);
    const held = ["file:util.py -> function:util.py:f", "file:util.py#2 -> function:util.py#2:f"];
    expect(await current(g, "CONTAINS")).toEqual(held);
    writeFileSync(join(root, "Util.py"), "<<<<<<< HEAD\n=======\n>>>>>>> other\n");
    writeFileSync(join(root, "util.py"), "\n\ndef f():\n    return 3\n");
    expect(statuses(await g.code.index(root))).toEqual({ "util.py": "updated" });
    expect(await current(g, "CONTAINS")).toEqual(held);
    const places = await Promise.all(["util.py", "util.py#2"].map((path) => g.entities.get(`function:${path}:f`)));
    expect(places.map((e) => [e!.properties.path, e!.properties.line])).toEqual([
      ["Util.py", 1],
      ["util.py", 3],
    ]);
  });

  it("never retires a source another insert stored under a code path", async () => {
    const root = tree(join(dir, "taken"), {
      "app.py": "def main():\n    pass\n",
      "b.py": "def b():\n    pass\n",
    });
    const g = open();
    const note = {
      entities: [
        { type: "Person", name: "Ann" },
        { type: "Service", name: "App" },
      ],
      relations: [{ from_entity: "person:ann", type: "OWNS", to_entity: "service:app" }],
    };
    await g.insert.facts(note, { source_id: "app.py" });
    const first = await g.code.index(root);
    const message = "another insert stored a source under this path; retire it or store it under another id";
    expect(first.skipped).toEqual([{ path: "app.py", reason: "source_taken", message }]);
    expect(statuses(first)).toEqual({ "b.py": "added" });
    await g.insert.facts(note, { source_id: "b.py" });
    rmSync(join(root, "b.py"));
    const second = await g.code.index(root);
    expect(second.skipped.map((s) => [s.path, s.reason])).toEqual([
      ["app.py", "source_taken"],
      ["b.py", "source_taken"],
    ]);
    expect([statuses(second), second.totals.retired]).toEqual([{}, 0]);
    expect(await current(g, "OWNS")).toEqual(["person:ann -> service:app"]);
    await g.sources.retire("app.py");
    await g.insert.text(readFileSync(join(root, "app.py"), "utf8"), { source_id: "app.py", facts: note });
    await g.sources.retire("app.py");
    expect(statuses(await g.code.index(root))).toEqual({ "app.py": "added" });
    writeFileSync(join(root, "app.py"), "def start():\n    pass\n");
    expect(statuses(await g.code.index(root))).toEqual({ "app.py": "updated" });
  });

  it("keeps edges to files of other languages an earlier run indexed when languages narrows a run", async () => {
    const root = tree(join(dir, "languages"), {
      "a.ts": 'import { help } from "./b.js";\n\nexport function run() {\n  help();\n}\n',
      "b.js": "export function help() {}\n",
    });
    const g = open();
    await g.code.index(root, { languages: ["typescript"] });
    expect(await current(g, "CALLS")).toEqual([]);
    await g.code.index(root);
    const calls = ["function:a.ts:run -> function:b.js:help"];
    expect(await current(g, "CALLS")).toEqual(calls);
    const again = await g.code.index(root, { languages: ["typescript"], limits: { files: 1 } });
    expect(again.files.map((f) => [f.path, f.status])).toEqual([["a.ts", "unchanged"]]);
    expect(again.skipped.map((s) => [s.path, s.reason])).toEqual([["b.js", "not_selected"]]);
    expect([await current(g, "CALLS"), await current(g, "IMPORTS")]).toEqual([calls, ["file:a.ts -> file:b.js"]]);
    rmSync(join(root, "b.js"));
    const deleted = await g.code.index(root, { languages: ["typescript"] });
    expect(statuses(deleted)).toEqual({ "a.ts": "updated", "b.js": "removed" });
    expect(await current(g, "CALLS")).toEqual([]);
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
