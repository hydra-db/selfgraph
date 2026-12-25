import { expect, it } from "vitest";
import type { SelfGraph } from "../src/index.js";
import { ids } from "../src/index.js";
import { forEachStore, freshGraphs } from "./helpers.js";

type Step = readonly [source: string, company: string, start: string];

const SCHEMA = {
  entities: [{ name: "Person" }, { name: "Company" }],
  relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }],
};
const ACME = ids.relationId("person:ann", "WORKS_AT", "company:acme");
const day = (at: Date | null): string | null => at?.toISOString().slice(0, 10) ?? null;

const job = (company: string, properties: Record<string, string> = {}) => ({
  entities: [
    { type: "Person", name: "Ann" },
    { type: "Company", name: company },
  ],
  relations: [
    { from_entity: "person:ann", type: "WORKS_AT", to_entity: `company:${company.toLowerCase()}`, properties },
  ],
});

async function jobs(g: SelfGraph, steps: readonly Step[], erase?: string): Promise<unknown[]> {
  for (const [source_id, company, event_time] of steps) {
    await g.insert.facts(job(company), { source_id, event_time });
  }
  if (erase) await g.sources.erase(erase);
  const seen = [(await g.relations.list()).items.map((r) => [r.to_entity, day(r.event_time), r.source_count])];
  for (const year of [2005, 2012, 2021, 2024, 2026]) {
    const { items } = await g.relations.list({ as_of: `${year}-06-01` });
    seen.push(items.map((r) => [r.to_entity, day(r.event_time)]) as never);
  }
  return seen;
}

await forEachStore("erase of a shared relation's start (#1977)", (store) => {
  const open = freshGraphs(store, "start");

  for (const bad of [
    ["bad", "Acme", "2025-01-01"],
    ["bad", "Acme", "2005-01-01"],
    ["bad", "Globex", "2004-01-01"],
  ] as const) {
    it(`leaves the graph as if ${bad[1]} from ${bad[2]} was never inserted`, async () => {
      const options = { schema: SCHEMA, contradiction: "supersede" } as const;
      for (const last of ["2010-01-01", "2022-01-01"]) {
        const steps: Step[] = [
          ["hr", "Globex", "2020-01-01"],
          ["cv", "Acme", last],
        ];
        const clean = await jobs(open(options), steps);
        for (const at of [0, 1, 2]) {
          expect(await jobs(open(options), steps.toSpliced(at, 0, bad), "bad")).toEqual(clean);
        }
      }
    });
  }

  it("takes the start off every version", async () => {
    const g = open();
    await g.insert.facts(job("Acme"), { source_id: "cv", event_time: "2010-01-01" });
    await g.insert.facts(job("Acme"), { source_id: "bad", event_time: "2025-01-01" });
    await g.insert.facts(job("Acme", { team: "red" }), { source_id: "hr" });
    await g.sources.erase("bad");
    const versions = await g.relations.versions(ACME);
    expect(new Set(versions.map((v) => day(v.event_time)))).toEqual(new Set(["2010-01-01"]));
    expect(versions.filter((v) => v.is_current).map((v) => v.properties)).toEqual([{ team: "red" }]);
  });

  it("keeps a start another source or a hand write gave", async () => {
    for (const [way, expected] of [
      ["source", "2025-01-01"],
      ["hand", "2010-01-01"],
      ["update", "2015-01-01"],
      ["none", null],
    ] as const) {
      const g = open();
      if (way === "hand" || way === "update") {
        await g.entities.create("Ann", "Person");
        await g.entities.create("Acme", "Company");
        await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: "2010-01-01" });
      } else await g.insert.facts(job("Acme"), { source_id: "cv" });
      await g.insert.facts(job("Acme"), { source_id: "bad", event_time: "2025-01-01" });
      if (way === "source") await g.insert.facts(job("Acme"), { source_id: "hr", event_time: "2025-01-01" });
      if (way === "update") await g.relations.update(ACME, { event_time: "2015-01-01" });
      await g.sources.erase("bad");
      expect([way, day((await g.relations.get(ACME))!.event_time)]).toEqual([way, expected]);
    }
  });

  it("ends again a relation only the erased start brought back", async () => {
    const g = open();
    await g.insert.facts(job("Acme"), { source_id: "cv", event_time: "2010-01-01" });
    await g.relations.end(ACME, { at: "2015-01-01" });
    await g.insert.facts(job("Acme"), { source_id: "bad", event_time: "2020-01-01" });
    expect((await g.relations.get(ACME))!.is_current).toBe(true);
    await g.sources.erase("bad");
    expect((await g.relations.list()).items).toEqual([]);
    const [kept] = await g.relations.versions(ACME, { newest_first: true });
    expect([day(kept!.event_time), day(kept!.invalidated_at), kept!.invalidated_by]).toEqual([
      "2010-01-01",
      "2015-01-01",
      null,
    ]);
  });
});
