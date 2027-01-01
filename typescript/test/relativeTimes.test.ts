import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { buildParser, main } from "../src/cli.js";
import { ValidationError } from "../src/errors.js";
import { DEFAULT_SETTINGS } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { parseTime } from "../src/validate.js";
import { captureOutput, forEachStore, freshGraphs, type StoreSpec, tempKuzu } from "./helpers.js";

const clock = vi.hoisted(() => ({ now: null as (() => Date) | null }));
vi.mock("../src/internal/time.js", async (original) => {
  const time = await original<typeof import("../src/internal/time.js")>();
  return { ...time, now: () => clock.now?.() ?? time.now() };
});

const AT = new Date("2026-01-15T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const REL =
  "is not a relative time, which is a positive whole number of m (minutes), h (hours), d (days), or w (weeks) before now, such as 7d";
const NAMED: Array<[string, string]> = [
  ["7M", REL],
  ["-1d", REL],
  ["now", REL],
  ["0000", "has a year out of range; years run from 0001 to 9999"],
  ["10000-01-01", "has a year out of range; years run from 0001 to 9999"],
  ["2024-02-30", "names a day that does not exist; month 02 of 2024 has 29 days"],
  ["2023-02-29", "names a day that does not exist; month 02 of 2023 has 28 days"],
  ["1700000000", "looks like a Unix timestamp, which is not read; pass ISO 8601 text (e.g. 2024-01-02T03:04:05Z)"],
];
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
  const { result: code, out, err } = await captureOutput(() => main(args));
  return { code, out, err };
}

afterEach(() => {
  clock.now = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("relative times", () => {
  it.each(NAMED)("names what is wrong with %j", (text, reason) => {
    expect(() => parseTime(text, "since", AT)).toThrow(`invalid since: '${text}' ${reason}`);
  });

  it("calls an invalid Date an invalid date", () => {
    expect(() => parseTime(new Date(Number.NaN), "as_of")).toThrow("as_of is an invalid date");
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

  const mcpPath = tempKuzu("selfgraph-relative-mcp-");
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
    expect(bad.err.startsWith(`error[invalid_argument]: invalid since: '7D' ${REL}`)).toBe(true);
    expect(bad.err).toContain("field: since");
    const help = buildParser()
      .commands.find((c) => c.name() === "diff")!
      .helpInformation();
    expect(help.replace(/\s+/g, " ")).toContain("relative such as 7d");
  });

  it("takes relative time arguments", async () => {
    await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: mcpPath, namespace: "relative_mcp" });
    const ok = async (name: string, args: Record<string, unknown>) => {
      const { result, isError } = await callTool(name, args);
      expect(isError, JSON.stringify(result)).toBe(false);
      return result as Record<string, unknown>;
    };
    await ok("insert_facts", { facts: { entities: PEOPLE.entities.slice(0, 2) } });
    const diff = await ok("graph_diff", { since: "7d", until: "1d" });
    expect(Date.parse(diff.until as string) - Date.parse(diff.since as string)).toBe(6 * DAY);
    const rel = await ok("create_relation", {
      from_entity: "person:ann",
      type: "WORKS_AT",
      to_entity: "company:acme",
      event_time: "3d",
    });
    const found = (await ok("retrieve", { query: "Ann", as_of: "1d", include_subgraph: true })) as {
      subgraph: { relations: Array<{ id: string }> };
    };
    expect(found.subgraph.relations.map((r) => r.id)).toEqual([rel.id]);
    const hidden = await callTool("neighbors", { entity_id: "person:ann", known_at: "1d" });
    expect(hidden.isError).toBe(true);
    expect((hidden.result as { code: string }).code).toBe("not_found");
    const { result, isError } = await callTool("retrieve", { query: "Ann", as_of: "7D" });
    expect(isError).toBe(true);
    expect((result as { error: string }).error).toBe(`invalid as_of: '7D' ${REL}`);
  });
});
