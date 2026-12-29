import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { KuzuStore, preferenceId, relationId, SelfGraph, SQLiteStore, ValidationError } from "../src/index.js";
import { deepEqual } from "../src/internal/py.js";

const SQLITE = Boolean(process.getBuiltinModule?.("node:sqlite"));
type Case = { texts: Record<string, string[]>; supersede?: boolean; steps: string[] };
const CASES: Record<string, Case> = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/facts_later_cases.json", import.meta.url), "utf8"),
);
const ONE_CITY = {
  entities: [{ name: "Team" }, { name: "City" }],
  relations: [{ type: "LEADS_TO", from: { types: ["Team"], max_count: 1 } }],
};

const finish = async (graph: SelfGraph, limit: number | null) => {
  for (const saved of (await graph.insert.waiting()).slice(0, limit ?? undefined)) {
    const passage = await graph.store.getNode(graph.namespace, "Chunk", `${saved.source_version}:chunk:0`);
    await graph.insert.text(passage!.text as string, { source_id: saved.source_id });
  }
};

/** The facts of a text of the shared cases, dated with the mark when there is one. */
function stated(text: string[], mark?: string) {
  const aliases = text.filter((line) => line.startsWith("alias ")).map((line) => line.slice(6));
  const facts = { entities: [] as object[], relations: [] as object[], preferences: [] as object[] };
  for (const line of text.slice(0, text.length - aliases.length)) {
    const [said = "", day = null] = line.split(" @ ");
    const [start = "", type, end = ""] = said.split(" ");
    const event_time = mark ?? day;
    const ends = { subject_entity: "person:ann", key: "food", value_entity: "food:rice" };
    if (type) facts.relations.push({ from_entity: start, type, to_entity: end, event_time });
    else facts.preferences.push({ ...ends, stance: start, event_time });
    for (const id of type ? [start, end] : ["person:ann", "food:rice"]) {
      const [kind, name] = id.split(":");
      facts.entities.push({ type: kind, name, aliases: name === "ann" ? aliases : [] });
    }
  }
  return facts as never;
}

/** Write the facts of a text without a source or with the date of the mark, or delete or end its first fact. */
async function byHand(graph: SelfGraph, what: string, text: string[], mark: string): Promise<void> {
  const [start = "", type, end = ""] = text[0]!.split(" @ ")[0]!.split(" ");
  if (what === "hand") await graph.insert.facts(stated(text));
  else if (what === "dated") await graph.insert.facts(stated(text, mark), { source_id: "dated" });
  else if (type) await graph.relations[what as "end" | "delete"](relationId(start, type, end));
  else await graph.preferences.delete(preferenceId("person:ann", start as never, "food", "food:rice"));
}

/** The current facts, their source counts, and the aliases, and how many versions of relations are stored. */
async function factsOf(graph: SelfGraph): Promise<[unknown, number]> {
  const relations = (await graph.relations.list()).items.map((r) => [r.id, r.source_count]);
  const ann = await graph.store.getNode(graph.namespace, "Entity", "person:ann");
  const aliases = [[...((ann?.aliases as string[]) ?? [])].sort(), ann?.source_aliases_json ?? null];
  const preferences = (await graph.preferences.list("person:ann")).items.map((p) => p.id).sort();
  const counts = await graph.store.countEdgeVersionsInNs(graph.namespace);
  const versions = counts.filter(([from, to]) => from === to).reduce((sum, row) => sum + Number(row.at(-1)), 0);
  return [[relations.sort(), preferences, aliases], versions];
}

/** Run one step, and tell whether it can run. */
async function take(graph: SelfGraph, step: string, late: boolean, empty: boolean): Promise<boolean> {
  const [source = "", what = "", later] = step.split(" ");
  if (step.startsWith("build")) {
    if (late) await finish(graph, step === "build1" ? 1 : null);
  } else if (what === "retire" || what === "erase") {
    if ((await graph.sources.get(source)) === null) return false;
    await graph.sources[what](source);
  } else {
    const facts = empty ? {} : late && later ? "later" : null;
    await graph.insert.text(`text ${what}`, { source_id: source, facts, replace_source: true });
  }
  return true;
}

/**
 * Run the steps with or without facts "later" and list the current facts, or null when a step cannot run.
 *
 * A late run adds the saves whose text was replaced, retired, or erased while it waited, and so never had facts.
 */
async function play(name: string, steps: string[], late: boolean, lost = new Set<number>()): Promise<unknown> {
  const { texts, supersede } = CASES[name]!;
  const options = supersede ? { schema: ONE_CITY, contradiction: "supersede" as const } : {};
  const extract = async (document: { text: string }) => stated(texts[document.text.split(" ").at(-1)!]!);
  const saves = new Map<string, [string, ...number[]]>();
  const graph = new SelfGraph(new SQLiteStore(":memory:"), { extractor: { extract }, ...options });
  try {
    let mark = new Date().toISOString();
    for (const [i, step] of steps.entries()) {
      const [what = "", name = ""] = step.split(" ");
      const [before = "", ...earlier] = saves.get(what) ?? [];
      if (name !== before && late && (await graph.insert.waiting()).some((row) => row.source_id === what)) {
        for (const save of earlier) lost.add(save);
      }
      saves.set(what, name === before ? [name, ...earlier, i] : [name, i]);
      if (step === "mark") {
        await new Promise((resolve) => setTimeout(resolve, 2));
        mark = new Date().toISOString();
        await new Promise((resolve) => setTimeout(resolve, 2));
      } else if (["hand", "dated", "delete", "end"].includes(what)) await byHand(graph, what, texts[name]!, mark);
      else if (!(await take(graph, step, late, !late && lost.has(i)))) return null;
    }
    const last = (await graph.insert.waiting()).slice(-1).map((row) => row.source_version);
    const saved = await Promise.all(last.map((id) => graph.store.getNode(graph.namespace, "SourceVersion", id)));
    await finish(graph, null);
    const found = await factsOf(graph);
    const rows = saved.map((row) => [row!.id as string, row!] as [string, typeof row & object]);
    await graph.store.upsertNodes(graph.namespace, "SourceVersion", rows);
    await finish(graph, null);
    expect(await factsOf(graph), `stopped at its end and repeated, ${name}: ${steps.join(" > ")}`).toEqual(found);
    return found[0];
  } finally {
    await graph.close();
  }
}

/** The last text of each source, in the order they were said, for steps where a withdrawn text left its date. */
function standing(steps: string[]): string[] {
  const said = new Map<string, string>();
  for (const [source = "", what] of steps.map((step) => step.split(" "))) {
    if (!what || said.get(source) === what) continue;
    said.delete(source);
    if (what !== "retire" && what !== "erase") said.set(source, what);
  }
  return [...said].map(([source, text]) => `${source} ${text}`);
}

it.skipIf(!SQLITE)(
  "random orders and known ones give the facts of normal inserts",
  async () => {
    let seed = 7;
    const pick = <T>(from: readonly T[]): T => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return from[Math.floor((seed / 2147483648) * from.length)]!;
    };
    const differs = async (name: string, steps: string[]): Promise<boolean | null> => {
      const lost = new Set<number>();
      const late = await play(name, steps, true, lost);
      const normal = await play(name, steps, false, lost);
      if (normal === null) return null;
      if (deepEqual(late, normal)) return false;
      return steps.includes("mark") || !deepEqual(late, await play(name, standing(steps), false));
    };
    const texts = ["A later", "A", "B later", "B", "retire", "erase"];
    const moves = [...["x", "y", "z"].flatMap((s) => texts.map((what) => `${s} ${what}`)), "build", "build1"];
    const wrong: string[] = [];
    for (const [name, { steps }] of Object.entries(CASES)) {
      for (const row of steps) if ((await differs(name, row.split(" > "))) !== false) wrong.push(`${name}: ${row}`);
    }
    for (const name of ["shared", "shared, supersede", "shared, one dated", "aliases", "stance"]) {
      for (let checked = 0; checked < 40; ) {
        const steps = Array.from({ length: pick([3, 4, 5, 6, 7]) }, () => pick(moves));
        const found = steps.some((step) => step.endsWith("later")) ? await differs(name, steps) : null;
        if (found !== null) checked++;
        if (found) wrong.push(`${name}: ${steps.join(" > ")}`);
      }
    }
    expect(wrong).toEqual([]);
  },
  60_000,
);

/** Read a text such as "Oslo @ 2024-07-01" as the city the team leads. */
const city = async (document: { text: string }) => {
  const [name = "", day] = document.text.split(" @ ");
  return stated([`team:core LEADS_TO city:${name.toLowerCase()}${day ? ` @ ${day}` : ""}`]);
};

it.skipIf(!SQLITE)("the judge never retires a fact stated after the save", async () => {
  const llm = { generate: async () => ({ retired: [1] }) } as never;
  const cities = async (...steps: string[]) => {
    const options = { extractor: { extract: city }, llm, contradiction: "llm" as const };
    const graph = new SelfGraph(new SQLiteStore(":memory:"), options);
    try {
      for (const step of steps) {
        const [, source = "", text = "", later] = /^(\w+) (.*?)( later)?$/.exec(step)!;
        if (source === "hand") await graph.insert.facts(await city({ text }));
        else await graph.insert.text(text, { source_id: source, facts: later ? "later" : null });
      }
      await finish(graph, null);
      return (await graph.relations.list()).items.map((r) => r.to_entity.slice(5)).sort();
    } finally {
      await graph.close();
    }
  };
  expect(await cities("x Oslo later", "y Rome")).toEqual(["oslo", "rome"]);
  expect(await cities("x Oslo later", "hand Rome")).toEqual(["oslo", "rome"]);
  expect(await cities("x Oslo @ 2024-07-01 later", "y Rome @ 2024-06-01")).toEqual(["oslo", "rome"]);
  expect(await cities("y Rome", "x Oslo later")).toEqual(["oslo"]);
  expect(await cities("z Oslo", "x Oslo later", "y Rome")).toEqual(["rome"]);
});

it.skipIf(!SQLITE)("a text saved again does not bring back a fact that ended meanwhile", async () => {
  const options = { extractor: { extract: city }, schema: ONE_CITY, contradiction: "supersede" as const };
  const graph = new SelfGraph(new SQLiteStore(":memory:"), options);
  try {
    await graph.insert.text("Oslo", { source_id: "x" });
    await graph.insert.text("Rome", { source_id: "y" });
    for (const replace_source of [false, true]) {
      await graph.insert.text("Oslo", { source_id: "x", facts: "later", force: true, replace_source });
      await finish(graph, null);
      expect((await graph.relations.list()).items.map((r) => r.to_entity)).toEqual(["city:rome"]);
    }
  } finally {
    await graph.close();
  }
});

it("a dated fact that lost gets no second version when its write stops and repeats", async () => {
  const writes = ["upsertNode", "upsertNodes", "createEdges", "updateCurrentEdge"] as const;
  const versions = async (stop: number): Promise<[number, number]> => {
    const store = new KuzuStore(":memory:");
    const options = { extractor: { extract: city }, schema: ONE_CITY, contradiction: "supersede" as const };
    const graph = new SelfGraph(store, options);
    let done = 0;
    try {
      await graph.insert.text("Rome @ 2024-06-01", { source_id: "x" });
      await graph.insert.text("Oslo @ 2024-07-01", { source_id: "z" });
      await graph.insert.text("Oslo @ 2024-01-01", { source_id: "y", facts: "later" });
      const target = store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      for (const name of writes) {
        const write = target[name]!.bind(store);
        target[name] = async (...args) => {
          done++;
          if (done === stop) throw new Error("stopped");
          return write(...args);
        };
      }
      await finish(graph, null).catch(() => {});
      for (const name of writes) Reflect.deleteProperty(store, name);
      await finish(graph, null);
      const oslo = relationId("team:core", "LEADS_TO", "city:oslo");
      return [(await store.listEdgeVersions(graph.namespace, oslo)).length, done];
    } finally {
      await graph.close();
    }
  };
  const [kept, total] = await versions(0);
  expect([kept, total > 10]).toEqual([2, true]);
  const wrong: number[] = [];
  for (let stop = 1; stop <= total; stop++) if ((await versions(stop))[0] > 2) wrong.push(stop);
  expect(wrong).toEqual([]);
}, 60_000);

it.skipIf(!SQLITE).each(["retire", "edit"])(
  "a late text keeps a strict max_count after another source withdrew its fact: %s",
  async (end) => {
    const texts: Record<string, string[]> = {
      A: ["team:core LEADS_TO city:rome @ 2024-01-01"],
      B: ["team:core LEADS_TO city:oslo @ 2024-05-01"],
    };
    const extract = async (document: { text: string }) => stated(texts[document.text] ?? []) as never;
    const strict = { schema: ONE_CITY, schema_mode: "strict", contradiction: "warn" } as const;
    const graph = new SelfGraph(new SQLiteStore(":memory:"), { extractor: { extract }, ...strict });
    await graph.insert.text("A", { source_id: "y", facts: "later" });
    await graph.insert.text("A", { source_id: "x" });
    if (end === "retire") await graph.sources.retire("x");
    else await graph.insert.text("nothing", { source_id: "x", replace_source: true });
    await graph.insert.text("B", { source_id: "z" });
    await expect(graph.insert.text("A", { source_id: "y" })).rejects.toThrow(ValidationError);
    expect((await graph.relations.list()).items.map((r) => r.to_entity)).toEqual(["city:oslo"]);
    await graph.close();
  },
);

const VALUES: { texts: Record<string, object>; steps: string[] } = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/facts_later_values.json", import.meta.url), "utf8"),
);

/** Run the steps, build what waits, and list the values. */
async function valuesAfter(steps: string, late: boolean): Promise<unknown[]> {
  const extract = async (document: { text: string }) => structuredClone(VALUES.texts[document.text]) as never;
  const options = { extractor: { extract }, schema: ONE_CITY, contradiction: "supersede" as const };
  const graph = new SelfGraph(new SQLiteStore(":memory:"), options);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 2));
  try {
    for (const step of steps.split(" > ")) {
      const [source = "", what = "", ...how] = step.split(" ");
      await tick();
      const facts = late && how.includes("later") ? "later" : null;
      const options = { source_id: source, replace_source: true, facts, force: how.includes("force") } as const;
      await graph.insert.text(what, options);
    }
    await tick();
    await finish(graph, null);
    const day = (time: Date | null) => (time && time.getFullYear() < 2025 ? time.toISOString() : null);
    const found: unknown[] = (await graph.entities.list()).items.map((e) => [e.id, e.properties, e.source_count]);
    for (const r of (await graph.relations.list()).items)
      found.push([r.id, r.properties, r.source_count, day(r.event_time)]);
    return [...found, ...(await graph.preferences.list("person:ann")).items.map((p) => [p.id, p.strength])];
  } finally {
    await graph.close();
  }
}

it.skipIf(!SQLITE).each(VALUES.steps)("a late text keeps every value given since its save: %s", async (steps) => {
  expect(await valuesAfter(steps, true)).toEqual(await valuesAfter(steps, false));
});
