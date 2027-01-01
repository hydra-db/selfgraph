import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterAll, expect, it, vi } from "vitest";

import { main } from "../src/cli.js";
import { DEFAULT_SETTINGS, type SelfGraph, ValidationError } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { forEachStore, freshGraphs, SINGLE_EMPLOYER, type StoreSpec, tempKuzu, uniqueNs } from "./helpers.js";

const Q3 = { valid_from: "2024-07-01", valid_to: "2024-10-01" };

const PRE_AS_OF_PLAIN =
  "W251bGwsbnVsbCxudWxsLGZhbHNlLG51bGwsbnVsbCwib3ZlcmxhcHMiLCJyZWxhdGlvbjo3NDE2NDkwYjA3ZTQ5N2NiMGQ4NDQ5M2EiXQ==";

const PRE_AS_OF_RANGE =
  "W251bGwsbnVsbCxudWxsLGZhbHNlLCIyMDI0LTA3LTAxIiwiMjAyNC0xMC0wMSIsIm92ZXJsYXBzIiwicmVsYXRpb246YTRiNjk4OTY3ZmNlYjJjNzJjYzgxZjgzIl0=";

const hired = (person: string, company: string, when: string) => ({
  entities: [
    { name: person, type: "Person" },
    { name: company, type: "Company" },
  ],
  relations: [
    {
      from_entity: `person:${person.toLowerCase()}`,
      type: "WORKS_AT",
      to_entity: `company:${company.toLowerCase()}`,
      event_time: when,
    },
  ],
});

async function staffed(g: SelfGraph): Promise<SelfGraph> {
  await g.insert.facts(hired("Ann", "Acme", "2024-02-10"));
  await g.insert.facts(hired("Bob", "Globex", "2024-08-05"));
  await g.insert.facts(hired("Cy", "Initech", "2024-11-20"));
  return g;
}

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "range");

  it("keeps retired relations to what known_at knew with include_invalidated", async () => {
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    await g.entities.create("Ann", "Person");
    await g.entities.create("Acme", "Company");
    await g.entities.create("Globex", "Company");
    const pause = () => new Promise((r) => setTimeout(r, 10));
    await pause();
    const before = new Date();
    await pause();
    const acme = await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: "2024-01-01" });
    await pause();
    const learned = new Date();
    await pause();
    await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: "2024-08-01" });
    const held = async (at: Record<string, string | Date>) =>
      (await g.relations.list({ include_invalidated: true, ...at })).items.map((r) => [r.to_entity, r.is_current]);
    expect(await held({ known_at: "2025-01-01" })).toEqual([]);
    expect(await held({ known_at: before })).toEqual([]);
    expect(await held({ known_at: learned })).toEqual([["company:acme", true]]);
    expect((await held({})).sort()).toEqual([
      ["company:acme", false],
      ["company:globex", true],
    ]);
    expect(await g.relations.get(acme.id)).toBeNull();
  });

  it("carries as_of and known_at in a list cursor", async () => {
    const g = await staffed(open({ schema: SINGLE_EMPLOYER }));
    const first = await g.relations.list({ limit: 1, as_of: "2024-09-01" });
    const rest = await g.relations.list({ limit: 1, cursor: first.next_cursor!, as_of: "2024-09-01" });
    expect([...first.items, ...rest.items].map((r) => r.from_entity).sort()).toEqual(["person:ann", "person:bob"]);
    for (const other of [{}, { as_of: "2024-12-01" }, { as_of: "2024-09-01", known_at: "2024-09-01" }]) {
      await expect(g.relations.list({ limit: 1, cursor: first.next_cursor!, ...other })).rejects.toMatchObject({
        code: "invalid_cursor",
      });
    }
  });

  it("resumes a list cursor from before as_of", async () => {
    const g = await staffed(open({ schema: SINGLE_EMPLOYER }));
    expect((await g.relations.list({ limit: 1 })).next_cursor).toBe(PRE_AS_OF_PLAIN);
    const rest = await g.relations.list({ limit: 2, cursor: PRE_AS_OF_PLAIN });
    expect(rest.items.map((r) => r.from_entity).sort()).toEqual(["person:ann", "person:bob"]);
    const window = { valid_from: "2024-07-01", valid_to: "2024-10-01" };
    expect((await g.relations.list({ limit: 1, ...window })).next_cursor).toBe(PRE_AS_OF_RANGE);
    const ranged = await g.relations.list({ cursor: PRE_AS_OF_RANGE, ...window });
    expect(ranged.items.map((r) => r.from_entity)).toEqual(["person:bob"]);
    for (const at of [{ as_of: "2024-09-01" }, { known_at: "2024-09-01" }]) {
      await expect(g.relations.list({ limit: 1, cursor: PRE_AS_OF_PLAIN, ...at })).rejects.toMatchObject({
        code: "invalid_cursor",
      });
    }
    const timed = (await g.relations.list({ limit: 1, as_of: "2024-12-01" })).next_cursor!;
    await expect(g.relations.list({ limit: 1, cursor: timed })).rejects.toMatchObject({ code: "invalid_cursor" });
  });

  it("iterates relations as of a time across pages", async () => {
    const g = await staffed(open({ schema: SINGLE_EMPLOYER }));
    const collect = async (at: Record<string, string | Date>) => {
      const seen: string[] = [];
      for await (const r of g.relations.iterate({ limit: 1, ...at })) seen.push(r.from_entity);
      return seen.sort();
    };
    expect(await collect({ as_of: "2024-09-01" })).toEqual(["person:ann", "person:bob"]);
    expect(await collect({ as_of: "2024-03-01" })).toEqual(["person:ann"]);
    expect(await collect({ as_of: "2024-09-01", known_at: new Date() })).toEqual(["person:ann", "person:bob"]);
  });

  it("checks a range on every read", async () => {
    const g = await staffed(open({ schema: SINGLE_EMPLOYER }));
    const cases: [Record<string, string>, string, string][] = [
      [{ as_of: "2024-08-01", ...Q3 }, "as_of", "pass as_of or a valid_from and valid_to range, not both"],
      [{ valid_mode: "starts" }, "valid_mode", "valid_mode starts needs valid_from or valid_to"],
      [{ valid_from: "2024-10-01", valid_to: "2024-07-01" }, "valid_to", "valid_from must be before valid_to"],
      [{ valid_from: "2024-10-01", valid_to: "2024-10-01" }, "valid_to", "valid_from must be before valid_to"],
      [{ ...Q3, valid_mode: "during" }, "valid_mode", "valid_mode must be overlaps or starts, got 'during'"],
      [{ valid_from: "soon" }, "valid_from", "invalid valid_from: 'soon' is not an ISO 8601"],
    ];
    for (const [bad, field, message] of cases) {
      for (const call of [
        () => g.search("Acme", bad),
        () => g.retrieve("Acme", bad),
        () => g.neighbors("company:acme", bad),
      ]) {
        const err = await call().catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ValidationError);
        expect((err as ValidationError).message).toContain(message);
        expect((err as ValidationError).field).toBe(field);
      }
    }
    await expect(g.relations.list({ valid_mode: "starts" })).rejects.toThrow("valid_mode starts needs");
    expect(() => g.relations.iterate({ valid_from: "2024-07-01" } as never)).toThrow(
      "unknown option 'valid_from' for relations.iterate",
    );
  });
}

await forEachStore("event-time ranges", suite);

const uri = tempKuzu("selfgraph-range-");
afterAll(close);

/**
 * Run the CLI in process against the suite's Kuzu file and parse what it prints.
 *
 * @param ns (string): the namespace.
 * @param args (string[]): the CLI arguments after the store flags.
 * @return (Promise<any>): the parsed stdout.
 */
async function cli(ns: string, args: string[]): Promise<any> {
  const chunks: string[] = [];
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown, cb?: unknown) => {
    chunks.push(String(chunk));
    if (typeof cb === "function") cb();
    return true;
  });
  try {
    expect(await main(["--store", "kuzu", "--uri", `${uri}-cli`, "--namespace", ns, ...args])).toBe(0);
  } finally {
    write.mockRestore();
  }
  return JSON.parse(chunks.join(""));
}

it("takes a range on the CLI and MCP", async () => {
  const ns = uniqueNs("range_cli");
  for (const [person, company, when] of [
    ["Ann", "Acme", "2024-02-10"],
    ["Bob", "Globex", "2024-08-05"],
    ["Cy", "Initech", "2024-11-20"],
  ] as const) {
    const file = join(dirname(uri), `${person}.json`);
    writeFileSync(file, JSON.stringify(hired(person, company, when)));
    await cli(ns, ["insert", "facts", file]);
  }
  const window = ["--valid-from", "2024-07-01", "--valid-to", "2024-10-01"];
  const listed = (await cli(ns, ["relation", "list", ...window, "--valid-mode", "starts"])).items;
  expect(listed.map((r: { from_entity: string }) => r.from_entity)).toEqual(["person:bob"]);
  const then = (await cli(ns, ["relation", "list", "--as-of", "2024-09-01"])).items;
  expect(then.map((r: { from_entity: string }) => r.from_entity).sort()).toEqual(["person:ann", "person:bob"]);
  const hits = (await cli(ns, ["search", "Initech", "Globex", ...window])).hits;
  expect(hits.map((h: { id: string }) => h.id)).toEqual(["company:globex"]);
  const walked = (await cli(ns, ["neighbors", "company:acme", ...window])).relations;
  expect(walked.map((r: { from_entity: string }) => r.from_entity)).toEqual(["person:ann"]);
  const found = (await cli(ns, ["retrieve", "Globex", ...window, "--valid-mode", "starts"])).subgraph.relations;
  expect(found.map((r: { from_entity: string }) => r.from_entity)).toEqual(["person:bob"]);

  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, tools: "all", namespace: uniqueNs("range_mcp") });
  for (const fact of [hired("Ann", "Acme", "2024-02-10"), hired("Bob", "Globex", "2024-08-05")]) {
    expect((await callTool("insert_facts", { facts: fact })).isError).toBe(false);
  }
  const ok = async (name: string, args: Record<string, unknown>): Promise<any> => {
    const { result, isError } = await callTool(name, args);
    expect(isError, JSON.stringify(result)).toBe(false);
    return result;
  };
  const items = (await ok("list_relations", { ...Q3, valid_mode: "starts" })).items;
  expect(items.map((r: { from_entity: string }) => r.from_entity)).toEqual(["person:bob"]);
  const early = (await ok("list_relations", { as_of: "2024-05-01" })).items;
  expect(early.map((r: { from_entity: string }) => r.from_entity)).toEqual(["person:ann"]);
  expect((await ok("search", { query: "Acme", valid_to: "2024-02-01" })).hits).toEqual([]);
  const near = (await ok("neighbors", { entity_id: "company:globex", ...Q3 })).relations;
  expect(near.map((r: { from_entity: string }) => r.from_entity)).toEqual(["person:bob"]);
  const args = { query: "Globex Acme", ...Q3, valid_mode: "starts", include_subgraph: true };
  const subgraph = (await ok("retrieve", args)).subgraph;
  expect(subgraph.relations.map((r: { from_entity: string }) => r.from_entity)).toEqual(["person:bob"]);
  const { result, isError } = await callTool("retrieve", { query: "Acme", as_of: "2024-08-01", ...Q3 });
  expect(isError).toBe(true);
  expect(JSON.stringify(result)).toContain("pass as_of or a valid_from and valid_to range");
});
