import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterAll, expect, it, vi } from "vitest";

import { main } from "../src/cli.js";
import { DEFAULT_SETTINGS } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { forEachStore, freshGraphs, SINGLE_EMPLOYER, type StoreSpec, tempKuzu, uniqueNs } from "./helpers.js";

const Q3 = { valid_from: "2024-07-01", valid_to: "2024-10-01" };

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

  it("reads a range as the graph held it with known_at", async () => {
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    await g.insert.facts(hired("Ann", "Acme", "2024-01-01"));
    await new Promise((r) => setTimeout(r, 10));
    const learned = new Date();
    await new Promise((r) => setTimeout(r, 10));
    await g.insert.facts(hired("Ann", "Globex", "2024-08-01"));
    const then = (await g.retrieve("Ann", { ...Q3, known_at: learned })).subgraph.relations;
    expect(then.map((r) => r.to_entity)).toEqual(["company:acme"]);
    const now = (await g.retrieve("Ann", Q3)).subgraph.relations;
    expect(now.map((r) => r.to_entity).sort()).toEqual(["company:acme", "company:globex"]);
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
