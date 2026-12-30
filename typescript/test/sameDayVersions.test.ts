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

  it.each(
    MODES.flatMap(([mode, options]) =>
      [DAY, new Date(`${DAY}T00:00:00Z`), `${DAY}T00:00:00Z`].map((today) => ({ mode, options, today })),
    ),
  )("a version dated the day an undated one was saved replaces it: $mode $today", async ({ options, today }) => {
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
  });

  it.each(
    MODES.flatMap(([mode, options]) =>
      ["2026-06-16", "2026-05-17", "2026-05", "2025", "2026-06", "2026", "1d", `${DAY}T00:00:00+05:30`].map(
        (older) => ({ mode, options, older }),
      ),
    ),
  )("a version dated before the undated one stays history: $mode $older", async ({ mode, options, older }) => {
    const g = open(options);
    await save(g, "Acme");
    turn(15);
    const backfill = await save(g, "Globex", older);
    expect(await employers(g)).toEqual(only("acme"));
    expect(codes(backfill)).toEqual(mode === "warn" ? [] : ["contradiction_out_of_order"]);
    expect(await employers(g, { as_of: `${DAY}T09:30:00Z` })).toEqual(only("globex"));
    await save(g, "Initech", DAY);
    expect(await employers(g)).toEqual(only("initech"));
  });

  it.each(MODES)("only the date alone outranks a save later that day: %s", async (_mode, options) => {
    for (const [eventTime, current] of [
      [`${DAY}T09:00:00Z`, "acme"],
      ["6h", "acme"],
      [DAY, "globex"],
    ] as const) {
      const g = open(options);
      turn(10);
      await save(g, "Acme");
      turn(15);
      await save(g, "Globex", eventTime);
      expect(await employers(g)).toEqual(only(current));
    }
  });

  it.each(
    MODES.flatMap(([mode, options]) => [
      { mode, options, when: "that day", again: () => turn(18) },
      { mode, options, when: "after midnight", again: () => turn(0, 1, 18) },
    ]),
  )("a retry of a version dated that day changes nothing: $mode $when", async ({ options, again }) => {
    const g = open(options);
    await save(g, "Acme");
    turn(23, 59);
    await save(g, "Globex", DAY);
    again();
    const retry = await save(g, "Globex", DAY);
    expect([await employers(g), retry.warnings, retry.source_diff!.retired]).toEqual([only("globex"), [], []]);
  });

  it("the day of an undated version is the day it was saved, not the day of the call", async () => {
    const g = open();
    turn(23, 50, 16);
    await save(g, "Acme");
    turn(0, 10);
    await save(g, "Globex", "2026-06-16");
    expect(await employers(g)).toEqual(only("globex"));
  });

  it.each(MODES)("a third version does not wait for one a date replaced: %s", async (_mode, options) => {
    for (const last of [`${DAY}T09:00:00Z`, `${DAY}T12:00:00Z`, null, DAY]) {
      const g = open(options);
      turn(10);
      await save(g, "Acme");
      turn(15);
      await save(g, "Globex", DAY);
      turn(18);
      await save(g, "Initech", last);
      expect(await employers(g)).toEqual(only("initech"));
      await save(g, "Umbrella", "2026-06-16");
      expect(await employers(g)).toEqual(only("initech"));
    }
  });

  it("a time given for the first version outranks the date alone", async () => {
    for (const [given, current] of [
      [`${DAY}T09:00:00Z`, "acme"],
      [null, "globex"],
    ] as const) {
      const g = open();
      turn(10);
      await save(g, "Acme", given);
      turn(15);
      await save(g, "Globex", DAY);
      expect(await employers(g)).toEqual(only(current));
    }
  });

  it("a restored version counts as undated unless it came back with a time", async () => {
    for (const [given, current] of [
      [`${DAY}T12:00:00Z`, "acme"],
      [null, "initech"],
    ] as const) {
      const g = open();
      turn(10);
      await save(g, "Acme");
      turn(11);
      await save(g, "Globex");
      turn(13);
      await save(g, "Acme", given);
      turn(15);
      await save(g, "Initech", DAY);
      expect(await employers(g)).toEqual(only(current));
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
