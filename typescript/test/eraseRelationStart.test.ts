import { expect, it } from "vitest";
import { ids, SelfGraph } from "../src/index.js";
import { forEachStore, freshGraphs } from "./helpers.js";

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

async function take(g: SelfGraph, step: string): Promise<void> {
  const [who, year] = step.split(" ") as [string, string];
  const event_time = `${year}-01-01`;
  if (who === "update") await g.relations.update(ACME, { event_time });
  else if (who.startsWith("@")) {
    const source_id = who.slice(1);
    await g.insert.facts({ entities: job("Acme").entities }, { source_id });
    await g.relations.update(ACME, { event_time, evidence: [{ source_id }] });
  } else if (who === "hand") {
    await g.entities.create("Ann", "Person");
    await g.entities.create("Acme", "Company");
    await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time });
  } else await g.insert.facts(job("Acme"), { source_id: who, event_time });
}

await forEachStore("erase of a shared relation's start (#1977)", (store) => {
  const open = freshGraphs(store, "start");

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
    expect(held).toEqual([["company:acme"], ["company:acme"]]);
  });

  it("dates a relation as if the source was never inserted", async () => {
    for (const [steps, erase, expected] of [
      ["cv 2010, bad 2020, bad 2025", "bad", [2010, true]],
      ["cv 2010, bad 2025, hr 2025", "bad", [2025, true]],
      ["cv 2020, bad 2020, hr 2025, bad 2020", "bad", [2025, true]],
      ["cv 2010, bad 2013, hr 2013, cv 2010, bad 2013, hr 2013", "bad", [2013, true]],
      ["hand 2010, hr 2018, bad 2010, update 2010", "bad", [2010, true]],
      ["cv 2010, bad 2020, update 2020", "bad", [2020, true]],
      ["cv 2010, bad 2020, update 2020, bad 2022", "bad", [2020, true]],
      ["cv 2010, bad 2020, update 2021", "bad", [2021, true]],
      ["cv 2010, bad 2020, @hr 2020", "bad", [2020, true]],
      ["cv 2010, @bad 2025", "bad", [2010, true]],
      ["cv 2010, bad 2020, @bad 2025", "bad", [2010, true]],
      ["hand 2010, @bad 2025", "bad", [2010, true]],
    ] as const) {
      const g = open();
      for (const step of steps.split(", ")) await take(g, step);
      for (const source of erase.split(" ")) await g.sources.erase(source);
      const [newest] = await g.relations.versions(ACME, { newest_first: true });
      expect([steps, newest!.event_time?.getUTCFullYear(), newest!.is_current]).toEqual([steps, ...expected]);
      if (steps.startsWith("cv") && !steps.includes("hr")) {
        await g.sources.erase("cv");
        expect(await g.relations.get(ACME)).toBeNull();
      }
    }
  });

  it.each<[string, Array<[string | undefined, null]>]>([
    ["bad red 2020, bad red 2021, bad blue 2022, cv - -", Array(3).fill([undefined, null])],
    ["bad red 2021, bad red 2020, bad blue 2020, hr - -", Array(3).fill([undefined, null])],
    ["cv blue -, cv red -, bad blue 2020, bad red 2022", [["blue", null], ...Array(3).fill(["red", null])]],
  ])("takes its values off versions whose start moved: %s", async (steps, expected) => {
    const g = open();
    for (const step of steps.split(", ")) {
      const [source_id, team, year] = step.split(" ") as [string, string, string];
      const facts = job("Acme", team === "-" ? {} : { team });
      await g.insert.facts(facts, { source_id, ...(year === "-" ? {} : { event_time: `${year}-01-01` }) });
    }
    await g.sources.erase("bad");
    const versions = (await g.relations.versions(ACME)).sort((a, b) => a.revision - b.revision);
    expect(versions.map((v) => [v.properties.team, v.event_time])).toEqual(expected);
  });
});
