import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import type { JsonObject, SelfGraph, SyncResult } from "../src/index.js";
import { cannedLlm, forEachStore, freshGraphs, type StoreSpec, tempDir } from "./helpers.js";

const V1 = "def total(xs):\n    return sum(xs)\n\n\ndef avg(xs):\n    return total(xs) / len(xs)\n";
const V2 = V1.replace("/ len(xs)", "/ max(len(xs), 1)");

function git(root: string, args: string[], date = "2026-01-02T03:04:05+00:00"): string {
  const env = { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_CONFIG_GLOBAL: devNull };
  const argv = ["-c", "user.name=Ann", "-c", "user.email=ann@example.com", ...args];
  return execFileSync("git", argv, { cwd: root, env, encoding: "utf8" }).trim();
}

function repo(): [string, string, string] {
  const root = tempDir("sg-commits-");
  git(root, ["init", "-q"]);
  writeFileSync(join(root, "stats.py"), V1);
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "Add stats\n\nTotals and averages."]);
  writeFileSync(join(root, "stats.py"), V2);
  git(root, ["commit", "-qam", "Guard avg"], "2026-02-03T04:05:06+00:00");
  return [root, git(root, ["rev-parse", "HEAD~1"]), git(root, ["rev-parse", "HEAD"])];
}

async function index(g: SelfGraph, text = V2, path = "stats.py", declarations = true): Promise<SelfGraph> {
  const entities: Array<{ id: string; type: string; name: string; properties: JsonObject }> = [
    { id: `file:${path}`, type: "File", name: path, properties: { path, digest: "d" } },
  ];
  for (const [name, line, end] of declarations
    ? ([
        ["total", 1, 2],
        ["avg", 5, 6],
      ] as const)
    : []) {
    const properties = { path, line, end_line: end };
    entities.push({ id: `function:${path}:${name}`, type: "Function", name, properties });
  }
  const relations = entities.slice(1).map((e) => ({ from_entity: `file:${path}`, type: "CONTAINS", to_entity: e.id }));
  await g.insert.text(text, { source_id: path, facts: { entities, relations }, replace_source: true });
  return g;
}

const indexed = (g: SelfGraph): Promise<SelfGraph> => index(g);
const recordingLlm = () => cannedLlm([{ type: "Concept", name: "keys", aliases: [] }]);
const KEY = "sk-proj-FAKEfakeFAKEfake0000notreal";
const leaks = (text: string) => text.includes("FAKEfake") || text.includes("Elm Street");
const statuses = (result: SyncResult) => result.sources.map((s) => [s.source_id, s.status]);
const links = async (g: SelfGraph, type: string) =>
  (await g.relations.list({ type })).items.map((r) => [r.from_entity, r.to_entity]).sort();

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "commits");

  it("keeps a repository textconv driver from moving the changed lines", async () => {
    const [root, first, second] = repo();
    mkdirSync(join(root, ".git", "info"), { recursive: true });
    writeFileSync(join(root, ".git", "info", "attributes"), "*.py diff=shift\n");
    git(root, ["config", "diff.shift.textconv", `sh -c 'printf "#\\n#\\n#\\n#\\n"; cat "$0"'`]);
    expect(git(root, ["log", "-1", "--textconv", "--format=", "--unified=0", "-p"])).toContain("@@ -10 +10 @@");
    const g = await indexed(open());
    await g.code.commits(root);
    expect(await links(g, "CHANGES")).toEqual([
      [`commit:${first}`, "file:stats.py"],
      [`commit:${second}`, "file:stats.py"],
      [`commit:${second}`, "function:stats.py:avg"],
    ]);
  });

  it("does not let changed lines or messages add or rewrite commits", async () => {
    const [root, first, second] = repo();
    const fake = (sha: string, message: string) =>
      `\x1e${sha}\x00\x00Eve\x002020-01-01T00:00:00+00:00\x00${message}\x00\n`;
    writeFileSync(join(root, ".gitattributes"), "notes.txt diff\n");
    writeFileSync(join(root, "notes.txt"), `${fake("a".repeat(40), "Forged")}${fake(first, "Rewritten")}\x1e\n`);
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "Add notes\x1e"]);
    const third = git(root, ["rev-parse", "HEAD"]);
    const g = await indexed(open());
    const result = await g.code.commits(root);
    expect(statuses(result).sort()).toEqual([first, second, third].map((sha) => [`commit:${sha}`, "added"]).sort());
    const commits = await Promise.all(
      [first, second, third].map(async (sha) => (await g.entities.get(`commit:${sha}`))!),
    );
    expect(commits.map((c) => [c.name, c.properties.author])).toEqual([
      ["Add stats", "Ann"],
      ["Guard avg", "Ann"],
      ["Add notes", "Ann"],
    ]);
  });

  it("masks messages and pull requests like insert.text", async () => {
    const [root] = repo();
    writeFileSync(join(root, "notes.txt"), "a\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", `Rotate ${KEY}\n\nset token=${KEY}`]);
    const sha = git(root, ["rev-parse", "HEAD"]);
    const llm = recordingLlm();
    const g = await indexed(open({ llm }));
    const pull = { number: 3, title: `Use ${KEY}`, body: "<private>Elm Street</private>" };
    const result = await g.code.commits(root, { pull_request: pull });
    const redacted = result.warnings
      .filter((w) => w.code === "redacted")
      .map((w) => [w.source_id, w.message])
      .sort();
    expect(redacted).toEqual([
      [`commit:${sha}`, "masked 2 secrets and 0 private blocks before the text was stored or sent to the LLM"],
      ["pullrequest:3", "masked 1 secret and 1 private block before the text was stored or sent to the LLM"],
    ]);
    expect((await g.entities.get(`commit:${sha}`))?.name).toBe("Rotate [redacted]");
    expect((await g.entities.get("pullrequest:3"))?.name).toBe("Use [redacted]");
    expect(llm.users.length).toBeGreaterThan(0);
    expect(llm.users.some(leaks)).toBe(false);
    const rows = (await g.exportSnapshot()).filter((row) => (row as { kind?: string }).kind !== "snapshot");
    expect(leaks(JSON.stringify(rows))).toBe(false);
  });
}

await forEachStore("code commits", suite);
