import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { InsertWarning, Relation, SelfGraph, SelfGraphOptions } from "../src/index.js";
import { resetClock } from "../src/internal/time.js";
import { L_SOURCE_VERSION } from "../src/labels.js";
import { forEachStore, freshGraphs, SINGLE_EMPLOYER, type StoreSpec, worksAt } from "./helpers.js";

type Reads = Record<string, string | string[]>;
const CASES: Array<[string, ...Array<string | Reads>]> = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/same_day_cases.json", import.meta.url), "utf8"),
);
const DAY = "2026-06-17";
const PEOPLE = [
  { type: "Person", name: "Ann" },
  ...["Acme", "Globex", "Initech", "Umbrella"].map((name) => ({ type: "Company", name })),
];
const SUPERSEDE: SelfGraphOptions = { schema: SINGLE_EMPLOYER, contradiction: "supersede" };
const MODES = Object.entries<SelfGraphOptions>({ warn: {}, supersede: SUPERSEDE });
type InsertOptions = NonNullable<Parameters<SelfGraph["insert"]["text"]>[1]>;

const moment = (text: string): string => `2026-06-${text}:00Z`;
const read = (key: string): { as_of?: string; known_at?: string } => {
  const [as_of, known] = key.split(" @ ") as [string, string?];
  return key === "now" ? {} : { as_of: moment(as_of), ...(known && { known_at: moment(known) }) };
};
const turn = (text: string, hours = 0): void => {
  vi.setSystemTime(Date.parse(moment(text)) + hours * 3_600_000);
};
const job = (company: string) => ({ entities: [...PEOPLE], relations: [worksAt("person:ann", `company:${company}`)] });
const save = (
  g: SelfGraph,
  company: string,
  eventTime: InsertOptions["event_time"] = null,
  options: Partial<InsertOptions> = {},
) => {
  const name = company.replace(/[*+]+/, "");
  return g.insert.text(`Ann works ${"again ".repeat(company.split("*").length - 1)}at ${name}.`, {
    source_id: "note",
    replace_source: true,
    facts: company.endsWith("+") ? "later" : job(name.toLowerCase()),
    event_time: eventTime,
    ...options,
  });
};
const codes = (result: { warnings: Array<{ code: string }> }): string[] => result.warnings.map((w) => w.code);

async function employers(g: SelfGraph, at: { as_of?: string; known_at?: string } = {}): Promise<string[]> {
  const found = await g.retrieve("Ann works at", at);
  const listed = Object.keys(at).length
    ? found.subgraph.relations
    : (await g.relations.list({ from_entity: "person:ann" })).items;
  const { hits } = await g.search("Ann works at", { kinds: ["passage"], ...at });
  const texts = [found.context.match(/^SOURCE \| .*/gm)?.join("\n") ?? "", hits.map((h) => h.passage!.text).join("\n")];
  const named = texts.map((text) => [...text.matchAll(/at (\w+)\./g)].map((m) => m[1]!.toLowerCase()));
  return [listed.map((r) => r.to_entity.slice("company:".length)), ...named].map((names) => names.sort().join(","));
}

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "sameday");

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    turn("17T10:00");
    resetClock();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetClock();
  });

  it.each(MODES)("every order of saves gives one employer at a time: %s", async (mode, options) => {
    for (const [name, ...items] of CASES) {
      const g = open(options);
      let last: { company: string; time: string; relations: Relation[]; warnings: InsertWarning[] } | undefined;
      for (const item of items) {
        if (typeof item === "string") {
          const [company, time, dated = null] = item.split(" ") as [string, string, string?];
          turn(time);
          if (company === "retire") await g.sources.retire("note");
          else last = { company: company.replaceAll("*", "").toLowerCase(), time, ...(await save(g, company, dated)) };
          continue;
        }
        turn(last!.time, 1);
        if (item.now === last!.company) expect(last!.relations[0]!.is_current, name).toBe(true);
        if (item[mode]) expect(codes(last!), name).toEqual(item[mode]);
        for (const [key, value] of Object.entries(item).filter(([, v]) => typeof v === "string")) {
          expect(await employers(g, read(key)), `${name}: ${key}`).toEqual([value, value, value]);
        }
      }
    }
  });

  it("facts and synced texts follow the same rule", async () => {
    const g = open();
    await g.insert.facts(job("acme"), { source_id: "note", replace_source: true });
    turn("17T15:00");
    const event_time = new Date(`${DAY}T00:00:00Z`);
    await g.insert.facts(job("globex"), { source_id: "note", replace_source: true, event_time });
    const { items } = await g.relations.list({ from_entity: "person:ann" });
    expect(items.map((r) => [r.to_entity, r.event_time])).toEqual([["company:globex", event_time]]);
    turn("17T10:00");
    const s = open();
    await s.insert.sync({ note: "Ann works at Acme." });
    turn("17T15:00");
    for (const status of ["updated", "unchanged"]) {
      const result = await s.insert.sync({ note: "Ann works at Globex." }, { event_time: { note: DAY } });
      expect(result.sources.map((r) => [r.source_id, r.status])).toEqual([["note", status]]);
      expect((await employers(s))[1]).toBe("globex");
    }
  });

  it("preferences and decisions follow the same rule", async () => {
    const g = open();
    const likes = { subject_entity: "person:ann", key: "employer", value_entity: "company:acme" };
    const stated = {
      entities: PEOPLE,
      preferences: [{ ...likes, stance: "preference" as const }],
      decisions: [{ title: "Join Acme", actor_entity: "person:ann" }],
    };
    const avoided = { entities: PEOPLE, preferences: [{ ...likes, stance: "disinterest" as const }] };
    await save(g, "Acme", null, { facts: stated });
    turn("17T15:00");
    await save(g, "Globex", DAY, { facts: avoided });
    expect((await g.preferences.list("person:ann")).items.map((p) => p.stance)).toEqual(["disinterest"]);
    expect((await g.decisions.list()).items.map((d) => d.status)).toEqual(["reversed"]);
  });

  it("a relation another source states keeps its time", async () => {
    const g = open(SUPERSEDE);
    await save(g, "Acme", null, { source_id: "other" });
    await save(g, "Acme");
    turn("18T10:00");
    await save(g, "Globex");
    turn("19T10:00");
    await save(g, "Initech", DAY);
    expect((await employers(g, { as_of: `${DAY}T05:00:00Z` }))[0]).toBe("initech");
    const [facts, , passages] = await employers(g, { as_of: `${DAY}T12:00:00Z` });
    expect([facts, passages]).toEqual(["acme", "acme,initech"]);
  });

  it("a version a stopped save left unfinished still ends at the date", async () => {
    const g = open();
    const { source_version } = await save(g, "Acme");
    turn("17T12:00");
    await save(g, "Globex");
    const row = await g.store.getNode(g.namespace, L_SOURCE_VERSION, source_version!);
    await g.store.upsertNode(g.namespace, L_SOURCE_VERSION, source_version!, { ...row, unfinished: true });
    turn("17T14:00");
    await save(g, "Initech", DAY);
    expect(await employers(g, read("17T11:00"))).toEqual(["initech", "initech", "initech"]);
  });

  it("a warning that another source keeps its relation stays", async () => {
    const g = open(SUPERSEDE);
    await save(g, "Acme", null, { source_id: "other" });
    const facts = job("acme");
    facts.entities.push({ type: "Person", name: "Bo" });
    facts.relations.push(worksAt("person:bo", "company:acme"));
    await save(g, "Acme", null, { facts });
    turn("17T15:00");
    const second = await save(g, "Globex", DAY);
    expect(codes(second)).toEqual(["contradiction_out_of_order", "fact_retired_by_source"]);
    expect((await employers(g))[0]).toBe("acme");
  });
}

await forEachStore("a version dated the day an undated one was saved", suite);
