import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { SelfGraph, SelfGraphOptions } from "../src/index.js";
import { resetClock } from "../src/internal/time.js";
import { forEachStore, freshGraphs, SINGLE_EMPLOYER, type StoreSpec, worksAt } from "./helpers.js";

const DAY = "2026-06-17";
const PEOPLE = [
  { type: "Person", name: "Ann" },
  ...["Acme", "Globex", "Initech", "Umbrella"].map((name) => ({ type: "Company", name })),
];
const SUPERSEDE: SelfGraphOptions = { schema: SINGLE_EMPLOYER, contradiction: "supersede" };
const MODES: Array<[string, SelfGraphOptions]> = [
  ["warn", {}],
  ["supersede", SUPERSEDE],
];
type InsertOptions = NonNullable<Parameters<SelfGraph["insert"]["text"]>[1]>;
type When = InsertOptions["event_time"];

type Step = [company: string, day: number, hour: number, eventTime: When];
const GLOBEX: Step = ["Globex", 18, 10, null];
const ACME: Step = ["Acme", 17, 10, null];
const EARLIER: Array<[string, ...Step[]]> = [
  ["one undated", ACME, GLOBEX],
  ["two undated", ACME, ["Umbrella", 17, 14, null], GLOBEX],
  ["dated after", ACME, ["Globex", 18, 10, "2026-06-18"]],
  ["dated before", ["Umbrella", 17, 9, "2020-01-01"], ACME, GLOBEX],
  ["nothing later", ACME, ["Globex", 17, 14, null]],
  ["nothing later, dated", ["Acme", 17, 10, "2020-01-01"], ["Globex", 17, 14, null]],
];

const turn = (hour: number, minute = 0, day = 17): void => {
  vi.setSystemTime(Date.UTC(2026, 5, day, hour, minute));
};
const job = (company: string) => ({ entities: [...PEOPLE], relations: [worksAt("person:ann", `company:${company}`)] });
const save = (g: SelfGraph, company: string, eventTime: When = null, options: Partial<InsertOptions> = {}) =>
  g.insert.text(`Ann works at ${company}.`, {
    source_id: "note",
    replace_source: true,
    facts: job(company.toLowerCase()),
    event_time: eventTime,
    ...options,
  });
const tell = async (g: SelfGraph, steps: Step[]): Promise<void> => {
  for (const [company, day, hour, eventTime] of steps) {
    turn(hour, 0, day);
    await save(g, company, eventTime);
  }
};
const only = (company: string): [string[], string[]] => [[company], [company]];
const codes = (result: { warnings: Array<{ code: string }> }): string[] => result.warnings.map((w) => w.code);

/**
 * List who Ann works for: by the current relations, or those read at a time, and by the text retrieve quotes.
 *
 * @param g (SelfGraph): the graph.
 * @param at ({ as_of?: string; known_at?: string }): the time of the read, or none for now.
 * @return (Promise<[string[], string[]]>): the companies of the relations, and of the quoted sentences.
 */
async function employers(g: SelfGraph, at: { as_of?: string; known_at?: string } = {}): Promise<[string[], string[]]> {
  const found = await g.retrieve("Ann works at", at);
  const listed = Object.keys(at).length
    ? found.subgraph.relations
    : (await g.relations.list({ from_entity: "person:ann" })).items;
  const quoted = [...found.context.matchAll(/^SOURCE \| Ann works at (\w+)\.$/gm)].map((m) => m[1]!.toLowerCase());
  return [listed.map((r) => r.to_entity.slice("company:".length)).sort(), quoted.sort()];
}

const passages = async (g: SelfGraph, asOf: string): Promise<string[]> =>
  (await g.search("Ann works at", { kinds: ["passage"], as_of: asOf })).hits
    .map((hit) => /at (\w+)\.$/.exec(hit.passage!.text)![1]!.toLowerCase())
    .sort();

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "sameday");

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    turn(10);
    resetClock();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetClock();
  });

  it.each([DAY, new Date(`${DAY}T00:00:00Z`), `${DAY}T00:00:00Z`])(
    "a version dated the day an undated one was saved replaces it: %s",
    async (today) => {
      for (const [, options] of MODES) {
        turn(10);
        const g = open(options);
        const first = await save(g, "Acme");
        turn(15);
        const second = await save(g, "Globex", today);
        expect(await employers(g)).toEqual(only("globex"));
        expect(codes(second)).toEqual(["fact_retired_by_source"]);
        expect(second.source_diff!.retired).toEqual([first.relations[0]!.id]);
        const [globex] = (await g.relations.list({ from_entity: "person:ann" })).items;
        expect(globex!.event_time).toEqual(new Date(`${DAY}T00:00:00Z`));
        turn(20);
        for (const hour of ["05", "12"]) {
          expect(await employers(g, { as_of: `${DAY}T${hour}:00:00Z` })).toEqual(only("globex"));
        }
        expect(await employers(g, { as_of: "2026-06-16T12:00:00Z" })).toEqual([[], []]);
        expect(await employers(g, { known_at: `${DAY}T12:00:00Z` })).toEqual(only("acme"));
        expect(await employers(g, { known_at: `${DAY}T16:00:00Z` })).toEqual(only("globex"));
      }
    },
  );

  it.each(["2026-06-16", "2026-05-17", "2026-05", "2025", "2026-06", "2026", "1d", `${DAY}T00:00:00+05:30`])(
    "a version dated before the undated one stays history: %s",
    async (older) => {
      for (const [mode, options] of MODES) {
        turn(10);
        const g = open(options);
        await save(g, "Acme");
        turn(15);
        const backfill = await save(g, "Globex", older);
        expect(await employers(g)).toEqual(only("acme"));
        expect(codes(backfill)).toEqual(mode === "warn" ? [] : ["contradiction_out_of_order"]);
        expect(await employers(g, { as_of: `${DAY}T09:30:00Z` })).toEqual(only("globex"));
        await save(g, "Initech", DAY);
        expect(await employers(g)).toEqual(only("initech"));
      }
    },
  );

  it.each([
    ["that day", () => turn(18)],
    ["after midnight", () => turn(0, 1, 18)],
  ] as const)("a retry of a version dated that day changes nothing: %s", async (_when, again) => {
    for (const [, options] of MODES) {
      turn(10);
      const g = open(options);
      await save(g, "Acme");
      turn(23, 59);
      await save(g, "Globex", DAY);
      again();
      const retry = await save(g, "Globex", DAY);
      expect([await employers(g), retry.warnings, retry.source_diff!.retired]).toEqual([only("globex"), [], []]);
    }
  });

  it.each(EARLIER)("a dated version is the only one read from its start to the next: %s", async (_name, ...steps) => {
    for (const [, options] of MODES) {
      const g = open(options);
      await tell(g, [...steps, ["Initech", 19, 10, DAY]]);
      turn(12, 0, 19);
      expect(await employers(g)).toEqual(only(steps.at(-1)![1] === 18 ? "globex" : "initech"));
      for (const time of ["00:00", "09:30", "12:00", "15:00", "23:59"]) {
        const at = `${DAY}T${time}:00Z`;
        expect([await employers(g, { as_of: at }), await passages(g, at)]).toEqual([only("initech"), ["initech"]]);
      }
      const known_at = "2026-06-18T20:00:00Z";
      expect(await employers(g, { as_of: `${DAY}T12:00:00Z`, known_at })).toEqual(only("acme"));
      expect(await employers(g, { as_of: "2026-06-18T12:00:00Z", known_at })).toEqual(only("globex"));
    }
  });

  it.each(MODES)("the order of versions saved or dated on one day: %s", async (_mode, options) => {
    const globex: Step = ["Globex", 17, 15, DAY];
    const back: Step[] = [ACME, ["Globex", 17, 11, null]];
    const cases: Array<[Step[], string]> = [
      [[["Acme", 17, 10, `${DAY}T09:00:00Z`], globex], "acme"],
      [[ACME, ["Globex", 17, 15, `${DAY}T09:00:00Z`]], "acme"],
      [[ACME, ["Globex", 17, 15, "6h"]], "acme"],
      [
        [
          ["Acme", 16, 23, null],
          ["Globex", 17, 1, "2026-06-16"],
        ],
        "globex",
      ],
      ...[`${DAY}T09:00:00Z`, `${DAY}T12:00:00Z`, null, DAY].map((last): [Step[], string] => [
        [ACME, globex, ["Initech", 17, 18, last], ["Umbrella", 17, 19, "2026-06-16"]],
        "initech",
      ]),
      [[...back, ["Acme", 17, 13, null], ["Initech", 17, 15, DAY]], "initech"],
      [[...back, ["Acme", 17, 13, `${DAY}T12:00:00Z`], ["Initech", 17, 15, DAY]], "acme"],
    ];
    for (const [steps, current] of cases) {
      const g = open(options);
      await tell(g, steps);
      expect(await employers(g), JSON.stringify(steps)).toEqual(only(current));
    }
  });

  it("a version dated the day its source was retired is current", async () => {
    const g = open();
    await save(g, "Acme");
    turn(12);
    await g.sources.retire("note");
    turn(15);
    await save(g, "Globex", DAY);
    expect(await employers(g)).toEqual(only("globex"));
  });

  it("facts and synced texts follow the same rule", async () => {
    const g = open();
    await g.insert.facts(job("acme"), { source_id: "note", replace_source: true });
    turn(15);
    await g.insert.facts(job("globex"), { source_id: "note", replace_source: true, event_time: DAY });
    expect((await employers(g))[0]).toEqual(["globex"]);
    turn(10);
    const s = open();
    await s.insert.sync({ note: "Ann works at Acme." });
    turn(15);
    for (const status of ["updated", "unchanged"]) {
      const result = await s.insert.sync({ note: "Ann works at Globex." }, { event_time: { note: DAY } });
      expect(result.sources.map((r) => [r.source_id, r.status])).toEqual([["note", status]]);
      expect((await employers(s))[1]).toEqual(["globex"]);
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
    turn(15);
    await save(g, "Globex", DAY, { facts: avoided });
    expect((await g.preferences.list("person:ann")).items.map((p) => p.stance)).toEqual(["disinterest"]);
    expect((await g.decisions.list()).items.map((d) => d.status)).toEqual(["reversed"]);
    turn(16);
    await save(g, "Initech", DAY, { facts: { entities: PEOPLE } });
    expect((await g.preferences.list("person:ann")).items).toEqual([]);
  });

  it("a relation another source states keeps its time", async () => {
    const g = open(SUPERSEDE);
    await save(g, "Acme", null, { source_id: "other" });
    await save(g, "Acme");
    turn(10, 0, 18);
    await save(g, "Globex");
    turn(10, 0, 19);
    await save(g, "Initech", DAY);
    expect((await employers(g, { as_of: `${DAY}T05:00:00Z` }))[0]).toEqual(["initech"]);
    expect((await employers(g, { as_of: `${DAY}T12:00:00Z` }))[0]).toEqual(["acme"]);
    expect(await passages(g, `${DAY}T12:00:00Z`)).toEqual(["acme", "initech"]);
  });

  it("a warning that another source keeps its relation stays", async () => {
    const g = open(SUPERSEDE);
    await save(g, "Acme", null, { source_id: "other" });
    const facts = job("acme");
    facts.entities.push({ type: "Person", name: "Bo" });
    facts.relations.push(worksAt("person:bo", "company:acme"));
    await save(g, "Acme", null, { facts });
    turn(15);
    const second = await save(g, "Globex", DAY);
    expect(codes(second)).toEqual(["contradiction_out_of_order", "fact_retired_by_source"]);
    expect((await employers(g))[0]).toEqual(["acme"]);
    expect((await g.sources.get("note"))!.source_version).toBe(second.source_version);
  });
}

await forEachStore("a version dated the day an undated one was saved", suite);
