import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { afterAll, expect, it, vi } from "vitest";

import { callTool, close, configure } from "../src/mcp.js";
import { DEFAULT_SETTINGS } from "../src/runtime.js";
import { tempDir, tempKuzu, uniqueNs } from "./helpers.js";

const dir = realpathSync(tempDir("sg-mcp-sync-"));
const uri = tempKuzu("sg-mcp-sync-");
afterAll(close);

type Synced = {
  sources: Array<{ source_id: string; status: string; source_diff: { retired: string[] } | null }>;
  warnings: Array<{ code: string; source_id: string; message: string }>;
};

it("sends each synced insert result as ids and counts unless full_result", async () => {
  const root = join(dir, "ids");
  mkdirSync(join(root, "notes"), { recursive: true });
  writeFileSync(join(root, "notes", "a.md"), "Alice works at Acme.");
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("mcp_sync_ids") });
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  type Reply = {
    sources: Array<{ result: { entities: unknown[]; counts?: { entities: number }; truncated?: boolean } }>;
  };
  try {
    const lean = ((await callTool("sync_folder", { directory: "notes" })).result as Reply).sources[0]!.result;
    expect(lean.entities.length > 0 && lean.entities.every((e) => typeof e === "string")).toBe(true);
    expect([lean.counts!.entities, lean.truncated]).toEqual([lean.entities.length, false]);
    writeFileSync(join(root, "notes", "a.md"), "Bob works at Acme.");
    const args = { directory: "notes", full_result: true };
    const full = ((await callTool("sync_folder", args)).result as Reply).sources[0]!.result;
    expect(full.entities.length > 0 && full.entities.every((e) => typeof e === "object")).toBe(true);
    expect("counts" in full).toBe(false);
  } finally {
    cwd.mockRestore();
  }
});

it("syncs a folder inside the MCP server's working directory", async () => {
  const root = join(dir, "project");
  mkdirSync(join(root, "notes"), { recursive: true });
  writeFileSync(join(root, "notes", "a.md"), "Alice works at Acme.");
  writeFileSync(join(root, "notes", "b.txt"), "Bob knows Carol.");
  writeFileSync(join(root, "notes", "empty.md"), " \n");
  writeFileSync(join(root, "kept.md"), "Carol knows Dan.");
  writeFileSync(join(dir, "secret.md"), "Dan met Erin.");
  symlinkSync(join(root, "kept.md"), join(root, "notes", "inner.md"));
  symlinkSync(join(dir, "secret.md"), join(root, "notes", "outer.md"));
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("mcp_sync") });
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  try {
    const first = (await callTool("sync_folder", { directory: "notes" })).result as Synced;
    expect(first.sources.map((s) => [s.source_id, s.status])).toEqual([
      ["a.md", "added"],
      ["b.txt", "added"],
      ["inner.md", "added"],
    ]);
    expect(first.warnings.slice(0, 1).map((w) => [w.code, w.source_id, w.message])).toEqual([
      ["source_skipped", "outer.md", "outer.md was skipped: it leads outside the server's working directory"],
    ]);
    const args = { directory: "notes", globs: ["*.md"], remove_missing: true };
    const narrowed = (await callTool("sync_folder", args)).result as Synced;
    expect(narrowed.sources.map((s) => [s.source_id, s.status])).toEqual([
      ["a.md", "unchanged"],
      ["inner.md", "unchanged"],
    ]);
    rmSync(join(root, "notes", "b.txt"));
    const second = (await callTool("sync_folder", args)).result as Synced;
    expect(second.sources.map((s) => [s.source_id, s.status])).toEqual([
      ["a.md", "unchanged"],
      ["b.txt", "removed"],
      ["inner.md", "unchanged"],
    ]);
    expect([second.sources[1]!.source_diff!.retired.length > 0, second.warnings.at(-1)!.code]).toEqual([
      true,
      "fact_retired_by_source",
    ]);
    for (const outside of ["..", dir, "notes/../.."]) {
      const { result, isError } = await callTool("sync_folder", { directory: outside });
      expect([isError, (result as { error: string }).error]).toEqual([
        true,
        `sync_folder reads only directories inside the server's working directory; '${outside}' is outside it`,
      ]);
    }
    const missing = (await callTool("sync_folder", { directory: "nope" })).result;
    expect(missing).toMatchObject({ error: "'nope' is not a directory", code: "invalid_argument", field: "directory" });
    cwd.mockReturnValue(homedir());
    const home = (await callTool("sync_folder", { directory: "." })).result as { error: string };
    expect(home.error).toMatch(/^sync_folder reads only .* the home or filesystem root here/);
  } finally {
    cwd.mockRestore();
  }
});
