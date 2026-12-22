import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { buildParser, main } from "../src/cli.js";
import { ValidationError } from "../src/errors.js";
import { close } from "../src/mcp.js";
import { parseTime } from "../src/validate.js";
import { forEachStore, freshGraphs, type StoreSpec, tempKuzu } from "./helpers.js";

const clock = vi.hoisted(() => ({ now: null as (() => Date) | null }));
vi.mock("../src/internal/time.js", async (original) => {
  const time = await original<typeof import("../src/internal/time.js")>();
  return { ...time, now: () => clock.now?.() ?? time.now() };
});

const AT = new Date("2026-01-15T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const PEOPLE = {
  entities: [
    { type: "Person", name: "Ann" },
    { type: "Company", name: "Acme" },
    { type: "Company", name: "Globex" },
  ],
};

/**
 * Run the CLI in process and collect what it writes.
 *
 * @param args (string[]): the CLI arguments.
 * @return (Promise<{ code: number; out: string; err: string }>): the exit code, stdout, and stderr.
 */
async function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown, ...rest: unknown[]) => {
    out.push(String(chunk));
    const done = rest.find((r) => typeof r === "function") as (() => void) | undefined;
    done?.();
    return true;
  });
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  try {
    const code = await main(args);
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

afterEach(() => {
  clock.now = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("relative times", () => {
  it("rejects a count that reaches before year one", () => {
    for (const text of ["520000w", `${"9".repeat(5000)}m`]) {
      expect(() => parseTime(text, "since", AT)).toThrow(/^since is outside the representable datetime range$/);
    }
    expect(parseTime("100000w", "since", AT).getUTCFullYear()).toBe(109);
  });
});

await forEachStore("relative times", (spec: StoreSpec) => {
  const open = freshGraphs(spec, "relative");

  it("takes event_time and as_of while facts items stay ISO 8601", async () => {
    const g = open();
    await g.insert.facts(PEOPLE);
    const before = Date.now();
    const acme = await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: "3d" });
    const after = Date.now();
    expect(acme.event_time!.getTime()).toBeGreaterThanOrEqual(before - 3 * DAY);
    expect(acme.event_time!.getTime()).toBeLessThanOrEqual(after - 3 * DAY);
    await g.relations.create("person:ann", "KNOWS", "company:globex");
    const facts = { relations: [{ from_entity: "person:ann", type: "VISITED", to_entity: "company:globex" }] };
    const marked = Date.now();
    const visited = (await g.insert.facts(facts, { event_time: "2w" })).relations[0]!;
    expect(visited.event_time!.getTime()).toBeGreaterThanOrEqual(marked - 14 * DAY);
    expect(visited.event_time!.getTime()).toBeLessThanOrEqual(Date.now() - 14 * DAY);
    const ids = (rels: Array<{ id: string }>) => rels.map((r) => r.id).sort();
    const wanted = [acme.id, visited.id].sort();
    expect(ids((await g.retrieve("Ann", { as_of: "1d" })).subgraph.relations)).toEqual(wanted);
    expect(ids((await g.neighbors("person:ann", { as_of: "1d" })).relations)).toEqual(wanted);
    expect((await g.retrieve("Ann", { known_at: "1d" })).subgraph.relations).toEqual([]);
    const relation = { from_entity: "person:ann", type: "VISITED", to_entity: "company:acme", event_time: "7d" };
    await expect(g.insert.facts({ relations: [relation] })).rejects.toThrow('invalid ISO 8601 string: "7d"');
    const schema = { entities: [{ name: "Company", properties: [{ name: "founded", type: "datetime" as const }] }] };
    const strict = open({ schema, schema_mode: "strict" });
    await expect(strict.entities.create("Initech", "Company", { properties: { founded: "7d" } })).rejects.toThrow(
      ValidationError,
    );
  });
});

describe("relative times on the CLI and MCP", () => {
  const cliPath = tempKuzu("selfgraph-relative-cli-");
  afterAll(close);

  it("takes relative time flags and says so in help", async () => {
    const kuzu = ["--store", "kuzu", "--uri", cliPath, "--namespace", "relative_cli"];
    for (const [name, type] of [
      ["Ann", "Person"],
      ["Acme", "Company"],
    ]) {
      expect((await cli([...kuzu, "entity", "create", "--name", name!, "--type", type!])).code).toBe(0);
    }
    const diff = JSON.parse((await cli([...kuzu, "diff", "--since", "7d", "--until", "1d", "--json"])).out);
    expect(Date.parse(diff.until) - Date.parse(diff.since)).toBe(6 * DAY);
    const before = Date.now();
    const created = await cli([
      ...kuzu,
      "relation",
      "create",
      "person:ann",
      "WORKS_AT",
      "company:acme",
      "--event-time",
      "3d",
    ]);
    const rel = JSON.parse(created.out);
    expect(Date.parse(rel.event_time)).toBeGreaterThanOrEqual(before - 3 * DAY);
    const found = JSON.parse((await cli([...kuzu, "retrieve", "Ann", "--as-of", "1d"])).out);
    expect(found.subgraph.relations.map((r: { id: string }) => r.id)).toEqual([rel.id]);
    const bad = await cli([...kuzu, "diff", "--since", "7D"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toMatch(/^error\[invalid_argument\]: invalid since: '7D' is not an ISO 8601 date or time/);
    expect(bad.err).toContain("or a relative time (e.g. 7d)");
    expect(bad.err).toContain("field: since");
    const help = buildParser()
      .commands.find((c) => c.name() === "diff")!
      .helpInformation();
    expect(help.replace(/\s+/g, " ")).toContain("relative such as 7d");
  });
});
