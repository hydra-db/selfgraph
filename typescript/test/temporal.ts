import { expect } from "vitest";
import { type Extractor, ids, type SelfGraph } from "../src/index.js";
import type { ContradictionMode, Schema, SchemaMode } from "../src/schema.js";
import { freshGraphs, type StoreSpec, worksAt } from "./helpers.js";

export const SPEC: Schema = {
  entities: [{ name: "Person" }, { name: "Company" }],
  relations: [
    { type: "WORKS_AT", aliases: ["employed by"], from: { types: ["Person"], max_count: 1 } },
    { type: "CEO_OF", to: { max_count: 1 } },
  ],
};
export const PEOPLE = [
  { type: "Person", name: "Ann" },
  { type: "Person", name: "Bob" },
  { type: "Company", name: "Acme" },
  { type: "Company", name: "Globex" },
  { type: "Company", name: "Initech" },
];
export const ACME = ids.relationId("person:ann", "WORKS_AT", "company:acme");
export const GLOBEX = ids.relationId("person:ann", "WORKS_AT", "company:globex");

export const annAt = (company: string, year?: number, properties?: Record<string, unknown>) =>
  worksAt("person:ann", `company:${company}`, year, properties);

export const at = (year: number): Date => new Date(Date.UTC(year, 0, 1));

export async function instant(): Promise<Date> {
  await new Promise((r) => setTimeout(r, 10));
  const stamp = new Date();
  await new Promise((r) => setTimeout(r, 10));
  return stamp;
}

/**
 * Replace source "note" with text stating one WORKS_AT relation of Ann, or none.
 *
 * @param g (SelfGraph): the graph.
 * @param company (string | null): the company Ann works at, or null for no relation.
 * @param version (number): a number that makes each text a new version.
 * @param eventTime (Date | undefined): the insert's event time.
 * @return (InsertResult): the insert result.
 */
export const note = (g: SelfGraph, company: string | null, version: number, eventTime?: Date) =>
  g.insert.text(`Ann works at ${company} v${version}.`, {
    source_id: "note",
    replace_source: true,
    facts: { entities: PEOPLE, relations: company ? [annAt(company)] : [] },
    ...(eventTime ? { event_time: eventTime } : {}),
  });

export const employerLines: Extractor = {
  extract: async (doc) => ({
    entities: PEOPLE,
    relations: doc.text.split("\n").map((line) => {
      const [company, since] = line.replace("Ann works at ", "").split(" since ");
      return { ...annAt(company!.toLowerCase()), event_time: since };
    }),
  }),
};

export const employer = (company: string, year: number) => `Ann works at ${company} since ${year}-01-01`;

export const currentIds = async (g: SelfGraph) => (await g.relations.list()).items.map((r) => r.id);

/**
 * Replace source "note" with Acme, then Globex, then Acme again, and check Acme ends current.
 *
 * @param g (SelfGraph): a graph with contradiction "supersede".
 * @return (void): nothing.
 */
export async function restatesEarlier(g: SelfGraph): Promise<void> {
  await note(g, "acme", 0);
  await note(g, "globex", 1);
  const res = await note(g, "acme", 2);
  expect(res.source_diff!.added).toEqual([ACME]);
  expect(res.relations.map((r) => [r.id, r.is_current])).toEqual([[ACME, true]]);
  expect(await currentIds(g)).toEqual([ACME]);
}

export const retirements = async (g: SelfGraph) =>
  Object.fromEntries(
    (await g.relations.list({ include_invalidated: true, limit: 100 })).items.map((r) => [
      r.id,
      [r.is_current, r.invalidated_by, r.invalidated_at],
    ]),
  );

export const PARALLEL_ARRIVALS: Record<string, [number, number, Array<[string, string, string, number]>]> = {
  "three-parallel": [
    1,
    2,
    [
      ["f4", "ann", "acme", 10],
      ["f0", "ann", "acme", 11],
      ["f1", "ann", "acme", 12],
    ],
  ],
  "other-end-unread": [
    2,
    2,
    [
      ["f0", "ann", "initech", 3],
      ["f1", "ann", "acme", 4],
      ["f3", "ann", "initech", 11],
      ["f2", "bob", "initech", 12],
    ],
  ],
  "pair-at-third-relation": [
    2,
    2,
    [
      ["f0", "bob", "acme", 6],
      ["f2", "bob", "initech", 3],
      ["f4", "bob", "acme", 1],
      ["f5", "ann", "acme", 9],
    ],
  ],
  "limit-two-from": [
    2,
    1,
    [
      ["f0", "ann", "acme", 7],
      ["f1", "ann", "acme", 3],
      ["f2", "ann", "acme", 4],
      ["f4", "ann", "initech", 2],
    ],
  ],
  "mixed-ends": [
    2,
    1,
    [
      ["f1", "ann", "acme", 7],
      ["f2", "ann", "acme", 5],
      ["f3", "ann", "initech", 8],
    ],
  ],
};

export const insert = (g: SelfGraph, relations: object[], contradiction?: ContradictionMode) =>
  g.insert.facts({ relations } as never, { contradiction });

export const current = async (g: SelfGraph) =>
  (await g.relations.list({ from_entity: "person:ann" })).items.map((r) => r.id);

export const employers = async (g: SelfGraph, when: string, knownAt?: Date) =>
  (await g.neighbors("person:ann", { as_of: when, ...(knownAt ? { known_at: knownAt } : {}) })).relations.map(
    (r) => r.to_entity,
  );

/**
 * Open fresh graphs for a store: plain, capped at a WORKS_AT cardinality, or with the SPEC schema and PEOPLE inserted.
 *
 * @param spec (StoreSpec): the store under test.
 * @return (object): open, cappedGraph and graph.
 */
export function temporalGraphs(spec: StoreSpec) {
  const open = freshGraphs(spec, "temporal");

  const cappedGraph = async (fromMax: number, toMax: number) => {
    const spec: Schema = {
      entities: [{ name: "Person" }, { name: "Company" }],
      relations: [
        {
          type: "WORKS_AT",
          from: { types: ["Person"], max_count: fromMax },
          to: { types: ["Company"], max_count: toMax },
        },
      ],
    };
    const g = open({ schema: spec, contradiction: "supersede" });
    await g.insert.facts({ entities: PEOPLE });
    return g;
  };

  async function graph(contradiction: ContradictionMode = "warn", schemaMode: SchemaMode = "warn") {
    const g = open({ schema: SPEC, schema_mode: schemaMode, contradiction });
    await g.insert.facts({ entities: PEOPLE });
    return g;
  }

  return { open, cappedGraph, graph };
}
