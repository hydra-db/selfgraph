import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { beforeAll, expect, it } from "vitest";

import { watchFolder } from "../src/cli.js";
import type { SyncResult } from "../src/index.js";
import { globPattern } from "../src/runtime.js";
import { buildCli, captureLog, cliError, freshGraphs, KUZU_SPEC, runCli, tempDir } from "./helpers.js";

const dir = tempDir("sg-sync-cli-");
const kuzu = ["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", "cli_sync"];
const cli = (args: string[]) => runCli([...kuzu, ...args], { env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined } });

const open = freshGraphs(KUZU_SPEC, "sync_watch");
const ROOT_OR_WINDOWS = process.getuid?.() === 0 || process.platform === "win32";

beforeAll(buildCli);

it("compiles globs where only ** spans directories", () => {
  const [deep, top] = [globPattern("**/*.md"), globPattern("*.md")];
  expect(["a.md", "x/y/a.md", "a.mdx", "a.txt"].map((p) => deep.test(p))).toEqual([true, true, false, false]);
  expect(["a.md", "x/a.md"].map((p) => top.test(p))).toEqual([true, false]);
  expect([globPattern("notes/?.txt").test("notes/a.txt"), globPattern("notes/?.txt").test("notes/ab.txt")]).toEqual([
    true,
    false,
  ]);
});

it("syncs a folder of text files, skipping hidden folders and files that are not UTF-8", () => {
  const folder = join(dir, "notes");
  for (const sub of ["deep", ".hidden"]) mkdirSync(join(folder, sub), { recursive: true });
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  writeFileSync(join(folder, "deep", "b.txt"), "Bob knows Carol.");
  writeFileSync(join(folder, ".hidden", "c.md"), "Dan met Erin.");
  writeFileSync(join(folder, "d.json"), "Dan met Erin.");
  writeFileSync(join(folder, "bad.md"), Buffer.from([0x43, 0x61, 0x66, 0xe9]));
  writeFileSync(join(folder, "empty.md"), " \n");
  const first = cli(["sync", folder]);
  expect(first.code).toBe(0);
  const out = first.out as SyncResult;
  expect(out.sources.map((s) => [s.source_id, s.status])).toEqual([
    ["a.md", "added"],
    ["deep/b.txt", "added"],
  ]);
  expect(out.warnings.slice(0, 1).map((w) => [w.code, w.source_id, w.message])).toEqual([
    ["source_skipped", "bad.md", "bad.md was skipped: it is not valid UTF-8 text"],
  ]);
  expect(out.warnings.map((w) => w.source_id)).not.toContain("empty.md");
  expect(first.err).toContain("selfgraph: source_skipped: bad.md was skipped: it is not valid UTF-8 text\n");
  rmSync(join(folder, "a.md"));
  const again = cli(["sync", folder, "--glob", "*.md", "--remove-missing"]);
  expect((again.out as SyncResult).sources.map((s) => [s.source_id, s.status])).toEqual([["a.md", "removed"]]);
  expect((cli(["sync", folder, "--glob", "**/*.zz", "--remove-missing"]).out as SyncResult).sources).toEqual([]);
});

it.skipIf(ROOT_OR_WINDOWS)("skips an unreadable directory and retires nothing", () => {
  const folder = join(dir, "locked-notes");
  mkdirSync(join(folder, "locked"), { recursive: true });
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  writeFileSync(join(folder, "b.md"), "Bob knows Carol.");
  writeFileSync(join(folder, "locked", "c.md"), "Dan met Erin.");
  const scoped = ["--namespace", "cli_sync_locked"];
  cli([...scoped, "sync", folder]);
  rmSync(join(folder, "b.md"));
  chmodSync(join(folder, "locked"), 0);
  let out: SyncResult;
  try {
    out = cli([...scoped, "sync", folder, "--remove-missing"]).out as SyncResult;
  } finally {
    chmodSync(join(folder, "locked"), 0o755);
  }
  expect(out.sources.map((s) => [s.source_id, s.status])).toEqual([["a.md", "unchanged"]]);
  expect(out.warnings.map((w) => [w.code, w.source_id, w.message])).toEqual([
    ["source_skipped", null, "locked/ was skipped: it cannot be read"],
  ]);
  const again = cli([...scoped, "sync", folder, "--remove-missing"]).out as SyncResult;
  expect(again.sources.map((s) => [s.source_id, s.status])).toEqual([
    ["a.md", "unchanged"],
    ["b.md", "removed"],
    ["locked/c.md", "unchanged"],
  ]);
});

it.skipIf(process.platform === "win32")("passes over an odd name it does not match when removing missing files", () => {
  const folder = join(dir, "odd-notes");
  mkdirSync(folder);
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  writeFileSync(join(folder, "b.md"), "Bob knows Carol.");
  writeFileSync(join(folder, "c.txt"), "Dan met Erin.");
  writeFileSync(join(folder, "pic\nx.png"), "png");
  const scoped = ["--namespace", "cli_sync_odd"];
  cli([...scoped, "sync", folder]);
  rmSync(join(folder, "b.md"));
  const out = cli([...scoped, "sync", folder, "--glob", "*.md", "--remove-missing"]).out as SyncResult;
  expect(out.sources.map((s) => [s.source_id, s.status])).toEqual([
    ["a.md", "unchanged"],
    ["b.md", "removed"],
  ]);
});

it.skipIf(ROOT_OR_WINDOWS)("warns on a matched file it cannot stat and keeps it", () => {
  const folder = join(dir, "shut-notes");
  mkdirSync(join(folder, "shut"), { recursive: true });
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  writeFileSync(join(folder, "b.md"), "Bob knows Carol.");
  writeFileSync(join(folder, "shut", "c.md"), "Dan met Erin.");
  const scoped = ["--namespace", "cli_sync_shut"];
  cli([...scoped, "sync", folder]);
  rmSync(join(folder, "b.md"));
  chmodSync(join(folder, "shut"), 0o644);
  let out: SyncResult;
  try {
    out = cli([...scoped, "sync", folder, "--remove-missing"]).out as SyncResult;
  } finally {
    chmodSync(join(folder, "shut"), 0o755);
  }
  expect(out.sources.map((s) => [s.source_id, s.status])).toEqual([
    ["a.md", "unchanged"],
    ["b.md", "removed"],
  ]);
  expect(out.warnings.filter((w) => w.code === "source_skipped").map((w) => [w.source_id, w.message])).toEqual([
    ["shut/c.md", "shut/c.md was skipped: it cannot be read"],
  ]);
});

it("retires an emptied file and leaves sources the folder did not sync", () => {
  const [notes, other] = [join(dir, "scoped"), join(dir, "other")];
  mkdirSync(notes);
  mkdirSync(other);
  writeFileSync(join(notes, "a.md"), "Ann Lee works at Acme Corp.");
  writeFileSync(join(other, "b.md"), "Cy Fox works at Initech.");
  const scoped = ["--namespace", "cli_sync_scope"];
  cli([...scoped, "insert", "text", "Bob Ray works at Globex Inc.", "--source-id", "elsewhere/manual.txt"]);
  cli([...scoped, "sync", notes]);
  cli([...scoped, "sync", other]);
  writeFileSync(join(notes, "a.md"), "");
  const out = cli([...scoped, "sync", notes, "--remove-missing"]).out as SyncResult;
  expect(out.sources.map((s) => [s.source_id, s.status])).toEqual([["a.md", "removed"]]);
  const listed = cli([...scoped, "relation", "list"]).out as { items: Array<{ from_entity: string }> };
  expect(listed.items.map((r) => r.from_entity).sort()).toEqual(["thing:bob-ray", "thing:cy-fox"]);
});

it("rejects a missing directory and a bad interval", () => {
  const nope = join(dir, "nope");
  const missing = cli(["sync", nope]);
  expect([missing.code, missing.err]).toEqual([
    2,
    cliError("invalid_argument", `'${nope}' is not a directory`, "selfgraph sync", "directory"),
  ]);
  const watch = cli(["sync", dir, "--watch", "0"]);
  expect([watch.code, watch.err]).toEqual([
    2,
    cliError("invalid_argument", "--watch expects a positive number of seconds, got '0'", "selfgraph sync", "watch"),
  ]);
});

it("logs a failed sync while watching and keeps going", async () => {
  const folder = join(dir, "watch-fail");
  mkdirSync(folder);
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  const g = open({ extraction: "regex" });
  const sync = g.insert.sync.bind(g.insert);
  let calls = 0;
  g.insert.sync = async (sources, options) => {
    calls += 1;
    if (calls === 1) throw new Error("store hiccup");
    return sync(sources, options);
  };
  const lines = watchFolder(g, folder, { glob: [], watch: 0.01 });
  try {
    const { result, logged } = await captureLog(() => lines.next());
    expect(result.value).toBe("added a.md (1 added, 0 kept, 0 retired)");
    expect(logged).toContain("warning: sync failed: Error: store hiccup");
  } finally {
    await lines.return(undefined);
  }
});

it("retires a file deleted while another failed", async () => {
  const folder = join(dir, "watch-gone");
  mkdirSync(folder);
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  writeFileSync(join(folder, "b.md"), "Bob knows Carol.");
  const g = open({ extraction: "regex" });
  const insert = g.insert as unknown as { tracedText(body: string, options: object, restated: boolean): unknown };
  const text = insert.tracedText.bind(insert);
  insert.tracedText = async (body, options, restated) => {
    if (body.includes("BOOM")) throw new Error("provider 500");
    return text(body, options, restated);
  };
  const lines = watchFolder(g, folder, { glob: [], watch: 0.01, removeMissing: true });
  try {
    expect([(await lines.next()).value, (await lines.next()).value]).toEqual([
      "added a.md (1 added, 0 kept, 0 retired)",
      "added b.md (1 added, 0 kept, 0 retired)",
    ]);
    rmSync(join(folder, "b.md"));
    writeFileSync(join(folder, "a.md"), "BOOM");
    expect((await lines.next()).value).toBe("failed a.md");
    expect((await lines.next()).value).toMatch(/^removed b\.md/);
  } finally {
    await lines.return(undefined);
  }
});

it.skipIf(ROOT_OR_WINDOWS)("retires a file deleted while its directory was locked", async () => {
  const folder = join(dir, "watch-locked");
  const locked = join(folder, "locked");
  mkdirSync(locked, { recursive: true });
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  writeFileSync(join(locked, "c.md"), "Bob knows Carol.");
  const g = open({ extraction: "regex" });
  const sync = g.insert.sync.bind(g.insert);
  let calls = 0;
  g.insert.sync = async (sources, options) => {
    calls += 1;
    if (calls === 2) {
      chmodSync(locked, 0o755);
      rmSync(join(locked, "c.md"));
    }
    return sync(sources, options);
  };
  const lines = watchFolder(g, folder, { glob: [], watch: 0.01, removeMissing: true });
  try {
    expect([(await lines.next()).value, (await lines.next()).value]).toEqual([
      "added a.md (1 added, 0 kept, 0 retired)",
      "added locked/c.md (1 added, 0 kept, 0 retired)",
    ]);
    chmodSync(locked, 0);
    const late = new Promise((resolve) => setTimeout(() => resolve({ value: "timed out" }), 3000));
    const next = (await Promise.race([lines.next(), late])) as { value: string };
    expect(next.value).toMatch(/^removed locked\/c\.md/);
  } finally {
    chmodSync(locked, 0o755);
    await lines.return(undefined);
  }
});

it("watches a folder and syncs a changed file", async () => {
  const folder = join(dir, "watch");
  mkdirSync(folder);
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  writeFileSync(join(folder, "b.md"), "Bob knows Carol.");
  const lines = watchFolder(open({ extraction: "regex" }), folder, { glob: [], watch: 0.01 });
  try {
    expect([(await lines.next()).value, (await lines.next()).value]).toEqual([
      "added a.md (1 added, 0 kept, 0 retired)",
      "added b.md (1 added, 0 kept, 0 retired)",
    ]);
    writeFileSync(join(folder, "a.md"), "Alice works at Globex.");
    expect((await lines.next()).value).toBe("updated a.md (1 added, 0 kept, 1 retired)");
  } finally {
    await lines.return(undefined);
  }
});
