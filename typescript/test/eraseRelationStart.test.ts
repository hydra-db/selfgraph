import { expect, it } from "vitest";
import { ids, SelfGraph } from "../src/index.js";
import { forEachStore, freshGraphs } from "./helpers.js";

type Step = readonly [source: string | null, company: string, start: string];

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

async function jobs(g: SelfGraph, steps: readonly Step[], erase = ""): Promise<unknown[]> {
  for (const [source_id, company, event_time] of steps) {
    await g.insert.facts(job(company), { source_id, event_time });
  }
  for (const source of erase.split(" ").filter(Boolean)) await g.sources.erase(source);
  const seen = [(await g.relations.list()).items.map((r) => [r.to_entity, day(r.event_time), r.source_count])];
  for (const year of [2005, 2012, 2021, 2024, 2026]) {
    const { items } = await g.relations.list({ as_of: `${year}-06-01` });
    seen.push(items.map((r) => [r.to_entity, day(r.event_time)]) as never);
  }
  return seen;
}

async function take(g: SelfGraph, step: string): Promise<void> {
  const [who, year] = step.split(" ") as [string, string];
  const event_time = year === "-" ? undefined : `${year}-01-01`;
  if (who === "end") await g.relations.end(ACME, { at: event_time });
  else if (who === "update") await g.relations.update(ACME, { event_time });
  else if (who.startsWith("@")) {
    const source_id = who.slice(1);
    await g.insert.facts({ entities: job("Acme").entities }, { source_id });
    await g.relations.update(ACME, { event_time, evidence: [{ source_id }] });
  } else if (who === "hand") {
    await g.entities.create("Ann", "Person");
    await g.entities.create("Acme", "Company");
    await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time });
  } else if (who === "create") {
    await g.insert.facts({ entities: job("Acme").entities }, { source_id: "bad" });
    const evidence = [{ source_id: "bad" }];
    await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time, evidence });
  } else await g.insert.facts(job("Acme"), who === "none" ? { event_time } : { source_id: who, event_time });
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

  it.each<[string, string, string, string]>([
    ["b Globex 2013, a Globex 2008, x Acme 2022", "x a", "company:globex", "2013-01-01"],
    ["b Globex 2013, a Globex 2008, x Acme 2022", "a x", "company:globex", "2013-01-01"],
    ["a Init 2013, x Acme 2022, x Init 2025, b Acme 2008, - Init 2008", "x", "company:init", "2008-01-01"],
    ["a Init 2013, y Acme 2022, x Init 2025", "y x", "company:init", "2013-01-01"],
  ])(
    "keeps a job current whose rival is gone or starts elsewhere: %s without %s",
    async (given, erase, ...expected) => {
      const steps = given.split(", ").map((step): Step => {
        const [source, company, year] = step.split(" ") as [string, string, string];
        return [source === "-" ? null : source, company, `${year}-01-01`];
      });
      const [now] = await jobs(open({ schema: SCHEMA, contradiction: "supersede" }), steps, erase);
      expect((now as unknown[][]).map((job) => job.slice(0, 2))).toEqual([expected]);
    },
  );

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
    const relations = [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }];
    const schema = { entities: [{ name: "Person" }, { name: "Company" }], relations };
    const held: string[][] = [];
    for (const fresh of [false, true]) {
      const g = open({ schema, contradiction: "supersede" });
      await g.insert.facts(job("Globex"), { source_id: "b", event_time: "2008-01-01" });
      await g.insert.facts(job("Acme"), { source_id: "a", event_time: "2019-01-01" });
      await g.insert.facts(job("Acme"), { source_id: "x", event_time: "2013-01-01" });
      await (fresh ? new SelfGraph(g.store, { namespace: g.namespace }) : g).sources.erase("x");
      held.push((await g.relations.list({ as_of: "2015-06-01" })).items.map((r) => r.to_entity));
    }
    expect(held).toEqual([["company:globex"], ["company:globex"]]);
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

  it.each<[string, string, [number | undefined, boolean]]>([
    ["cv 2010, bad 2020, bad 2025", "bad", [2010, true]],
    ["cv 2010, bad 2025, hr 2025", "bad", [2025, true]],
    ["cv 2010, bad 2025, hr 2025", "bad hr", [2010, true]],
    ["cv 2020, bad 2020, hr 2025, bad 2020", "bad", [2025, true]],
    ["cv 2010, bad 2013, hr 2013, cv 2010, bad 2013, hr 2013", "bad", [2013, true]],
    ["cv 2010, end 2015, bad 2020, hr 2010", "bad", [2010, false]],
    ["cv 2010, end 2015, bad 2020, hr 2018", "bad", [2018, true]],
    ["cv 2010, end 2015, create 2020", "bad", [2010, false]],
    ["cv 2010, end 2015, bad 2020, cv -", "bad", [undefined, true]],
    ["cv 2010, end 2015, bad 2020, cv 2010, cv -", "bad", [undefined, true]],
    ["cv 2010, end 2015, bad -", "bad", [2010, false]],
    ["cv 2010, end 2015, bad -, hr -", "bad hr", [2010, false]],
    ["cv 2010, end 2015, bad -, none -", "bad", [undefined, true]],
    ["hand 2010, hr 2018, bad 2010, update 2010", "bad", [2010, true]],
    ["cv 2010, bad 2020, update 2020", "bad", [2020, true]],
    ["cv 2010, bad 2020, update 2020, bad 2022", "bad", [2020, true]],
    ["cv 2010, bad 2020, update 2021", "bad", [2021, true]],
    ["cv 2010, bad 2020, @hr 2020", "bad", [2020, true]],
    ["cv 2010, bad 2020, @hr 2020", "bad hr", [2010, true]],
    ["cv 2010, @bad 2025", "bad", [2010, true]],
    ["cv 2010, bad 2020, @bad 2025", "bad", [2010, true]],
    ["hand 2010, @bad 2025", "bad", [2010, true]],
  ])("dates %s without %s as if never inserted", async (steps, erase, expected) => {
    const g = open();
    for (const step of steps.split(", ")) await take(g, step);
    for (const source of erase.split(" ")) await g.sources.erase(source);
    const [newest] = await g.relations.versions(ACME, { newest_first: true });
    expect([newest!.event_time?.getUTCFullYear(), newest!.is_current]).toEqual(expected);
    if (steps.startsWith("cv") && !steps.includes("none") && !steps.includes("hr")) {
      await g.sources.erase("cv");
      expect(await g.relations.get(ACME)).toBeNull();
    }
  });

  it("restarts a relation when another source stated it undated", async () => {
    const g = open();
    await g.insert.facts(job("Acme"), { source_id: "cv", event_time: "2010-01-01" });
    await g.relations.end(ACME, { at: "2015-01-01" });
    await g.insert.facts(job("Acme"), { source_id: "bad" });
    const between = (await g.relations.get(ACME))!.created_at;
    await new Promise((done) => setTimeout(done, 5));
    await g.insert.facts(job("Acme"), { source_id: "hr" });
    await g.sources.erase("bad");
    expect((await g.relations.get(ACME))!.is_current).toBe(true);
    expect((await g.relations.list({ as_of: between })).items).toEqual([]);
  });

  it.each([
    ["2018-01-01", 2018],
    [undefined, undefined],
  ])("keeps the end of a relation another source restarts later, at %s", async (start, now) => {
    const g = open();
    await g.insert.facts(job("Acme"), { source_id: "cv", event_time: "2010-01-01" });
    await g.relations.end(ACME, { at: "2015-01-01" });
    await g.insert.facts(job("Acme"), { source_id: "bad", event_time: "2020-01-01" });
    await g.insert.facts(job("Acme"), { source_id: "hr", event_time: start });
    await g.sources.erase("bad");
    const held: number[] = [];
    for (const year of [2012, 2016, 2019]) {
      held.push((await g.relations.list({ as_of: `${year}-06-01` })).items.length);
    }
    expect(held).toEqual([1, 0, start ? 1 : 0]);
    const [kept] = (await g.relations.list()).items;
    expect(kept!.event_time?.getUTCFullYear()).toBe(now);
  });
});
