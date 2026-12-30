import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ValidationError } from "../src/errors.js";
import { colorOn, outputMode, summary } from "../src/output.js";
import { cliError, runCli, tempDir } from "./helpers.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");
const ANN = { id: "person:ann", type: "Person", name: "Ann", created_at: "T2", updated_at: "T2" };
const BOB = { ...ANN, id: "person:bob", name: "Bob", created_at: "T1" };
const KNOWS = {
  id: "relation:1",
  from_entity: "person:ann",
  to_entity: "person:bob",
  type: "KNOWS",
  created_at: "T2",
  revision: 2,
  is_current: false,
};
const SEARCH = {
  query: "Ann",
  reason: null,
  tiers: { seeds: "bm25", rerank: "off" },
  hits: [
    { kind: "entity", id: "person:ann", score: 1.2876, matched: ["ann", "annie"], entity: ANN },
    { kind: "passage", id: "passage:1", score: 0.0625, matched: [], passage: { source_id: "notes.md" } },
  ],
};
const INSERT = {
  source_id: "s1",
  source_version: "sv:1",
  created_at: "T2",
  entities: [ANN, BOB],
  relations: [KNOWS],
  preferences: [],
  decisions: [],
  warnings: [{ code: "basic_extraction", message: "no LLM" }],
  tiers: {},
  source_diff: { added: [], kept: [], retired: ["relation:0"] },
};
const SYNC = {
  sources: [
    {
      source_id: "a.md",
      status: "added",
      source_diff: { added: ["r1"], kept: [], retired: [] },
      counts: { source_diff: { added: 120, kept: 0, retired: 0 } },
    },
    { source_id: "b.md", status: "failed", source_diff: null },
  ],
  warnings: [],
};
const DOCTOR = {
  ok: false,
  checks: [
    { name: "settings", status: "ok", detail: "ok", fix: null },
    { name: "store", status: "fail", detail: "refused", fix: "start it" },
  ],
};

describe("CLI text output", () => {
  it.each([
    [SEARCH, {}, "entity   person:ann  1.288  ann, annie\npassage  notes.md  0.063\n2 hits"],
    [SEARCH, { quiet: true }, "person:ann\npassage:1"],
    [INSERT, {}, "source s1 (sv:1)\nentities: 1 created, 1 updated\nrelations: 1 updated\nretired: 1 relation"],
    [SYNC, {}, "added a.md (120 added, 0 kept, 0 retired)\nfailed b.md\n2 sources: 1 added, 1 failed"],
    [
      { items: [ANN, KNOWS], next_cursor: "c1" },
      {},
      "person:ann  Ann  (Person)\nrelation:1  person:ann -[KNOWS]-> person:bob  (retired)\nnext cursor: c1",
    ],
    [
      { start: ANN, neighbors: [{ distance: 1, entity: BOB }], relations: [KNOWS], truncated: true },
      {},
      "1  person:bob  Bob  (Person)\n1 entity, truncated",
    ],
    [
      { start: ANN, end: BOB, found: true, steps: [{ direction: "in", entity: BOB, relation: KNOWS }] },
      {},
      "person:ann  Ann  (Person)\n  <-[KNOWS]- person:bob  Bob  (Person)\n1 hop",
    ],
    [
      { query: "Ann", context: "GRAPH | Ann [Person]", subgraph: { entities: [ANN], relations: [] }, truncated: true },
      {},
      "GRAPH | Ann [Person]\n1 entity, 0 relations, truncated",
    ],
    [DOCTOR, {}, "ok    settings: ok\nfail  store: refused\n      fix: start it"],
    [{ namespace: "default", dry_run: false, entities: 2, relations: 1, sources: 1, source_versions: 1 }, {}, null],
  ])("summarizes %j like the Python CLI", (data, options, expected) => {
    expect(summary(data, options)).toBe(expected);
  });

  it("handles verbose warnings, status color, outputMode, and colorOn", () => {
    expect(summary(INSERT, { verbose: 1 })).not.toMatch(/warning:/);
    expect(summary({ ...ANN, warnings: [{ code: "c", message: "m" }] }, { verbose: 1 })).toMatch(/\nwarning: c: m$/);
    expect(summary(SYNC, { color: true })?.startsWith("\x1b[32madded\x1b[0m a.md (120 added")).toBe(true);
    for (const [flag, env, tty, expected] of [
      [undefined, undefined, true, "text"],
      [undefined, undefined, false, "json"],
      [undefined, "text", false, "text"],
      ["json", "text", true, "json"],
    ] as const) {
      expect(outputMode(flag, env, tty)).toBe(expected);
    }
    for (const [flag, env, tty, expected] of [
      ["never", { FORCE_COLOR: "1" }, true, false],
      ["always", { NO_COLOR: "1" }, false, true],
      [undefined, { NO_COLOR: "1", FORCE_COLOR: "1" }, true, false],
      [undefined, { FORCE_COLOR: "1" }, false, true],
      [undefined, { TERM: "dumb" }, true, false],
      [undefined, { TERM: "dumb", FORCE_COLOR: "1" }, true, true],
    ] as const) {
      expect(colorOn(flag, env, tty)).toBe(expected);
    }
  });

  it("prints text summaries, quiet ids, JSON fallbacks, and colored errors from the built CLI", () => {
    const store = ["--store", "kuzu", "--uri", join(tempDir("sg-cli-output-"), "g.kuzu")];
    const env = { SELFGRAPH_OUTPUT: undefined, NO_COLOR: undefined, SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined };
    const cli = (args: string[], extra: Record<string, string | undefined> = {}) =>
      runCli([...store, ...args], { env: { ...env, ...extra } });
    const create = cli(["-q", "--output", "text", "entity", "create", "--name", "Ann", "--type", "Person"]);
    expect([create.code, create.out, create.err]).toEqual([0, "person:ann\n", ""]);
    const lines = (cli(["search", "Ann", "--output", "text", "-v"]).out as string).split("\n");
    expect(lines[0]).toMatch(/^entity {3}person:ann {2}/);
    expect(lines.slice(1, 3)).toEqual(["1 hit", "tiers: rerank=off, seeds=bm25"]);
    expect(cli(["entity", "list"], { SELFGRAPH_OUTPUT: "text" }).out).toBe("person:ann  Ann  (Person)\n");
    const bad = cli(["search", "Ann"], { SELFGRAPH_OUTPUT: "pretty" });
    const message = "output must be one of auto, json, text, got 'pretty' (from SELFGRAPH_OUTPUT)";
    expect([bad.code, bad.err]).toEqual([2, cliError("invalid_setting", message, "selfgraph search", "output")]);
    expect(() => outputMode(undefined, "pretty", true)).toThrow(ValidationError);
    const colored = cli(["entity", "get", "nope", "--color", "always"]);
    expect([
      colored.code,
      colored.err.startsWith("\x1b[1;31merror[invalid_argument]\x1b[0m: entity id must be"),
    ]).toEqual([2, true]);
  });

  it.skipIf(sqlite === undefined)("prints JSON in text mode for a source and a dropped namespace", () => {
    const store = ["--store", "sqlite", "--uri", join(tempDir("sg-cli-output-"), "g.sqlite")];
    const cli = (args: string[]) => runCli([...store, ...args]);
    expect(cli(["upsert", "text", "Ada works at Acme.", "--source-id", "s1"]).code).toBe(0);
    for (const args of [
      ["source", "get", "s1"],
      ["drop-namespace", "--dry-run"],
    ]) {
      const json = cli(["--output", "json", ...args]);
      const text = cli(["--output", "text", ...args]);
      expect([json.code, text.code, text.out]).toEqual([0, 0, json.out]);
    }
  });

  it.each([
    [["--color", "never", "search"], { FORCE_COLOR: "1" }, false],
    [["search", "--color=always"], { NO_COLOR: "1" }, true],
    [["--color", "always", "--output", "pretty", "search", "Ann"], {}, true],
    [["--", "--color", "always"], {}, false],
  ])("honours --color for an error in the command line %j", (args, env, colored) => {
    const run = runCli(args, { env: { NO_COLOR: undefined, FORCE_COLOR: undefined, ...env } });
    expect([run.code, run.err.startsWith(colored ? "\x1b[1;31merror[" : "error[")]).toEqual([2, true]);
  });
});
