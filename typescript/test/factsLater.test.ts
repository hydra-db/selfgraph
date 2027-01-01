import { expect, it, vi } from "vitest";
import {
  ExtractionError,
  type Extractor,
  type InsertTextOptions,
  type LLMClient,
  SelfGraph,
  type SelfGraphOptions,
  ValidationError,
} from "../src/index.js";
import { clearSettled, waitingVersions } from "../src/ops.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const KEY = "sk-proj-FAKEfakeFAKEfake0000notreal";
const BASE = "Mara Lind owns the Billing Service. The Billing Service runs in Zurich and depends on Queue Seven.";
const NEXT = "Omar Reed owns the Billing Service. The Billing Service runs in Zurich.";

/** An extractor that links the first word of a text to its last, after running a step, and counts its calls. */
class Counting implements Extractor {
  calls = 0;
  constructor(public before: (text: string) => Promise<unknown> = async () => null) {}
  async extract(document: { text: string }) {
    this.calls++;
    await this.before(document.text);
    const words = document.text.split(/\s+/).filter((word) => /^\w+$/.test(word));
    const [first, last] = [words[0]!, words.at(-1)!];
    return {
      entities: [first, last].map((name) => ({ type: "Thing", name })),
      relations: [{ from_entity: `thing:${first}`, type: "LEADS_TO", to_entity: `thing:${last}` }],
    };
  }
}

/** Every stored entity, evidence record, passage, and source version of a graph, without its times. */
async function dump(graph: SelfGraph): Promise<unknown> {
  const out: Record<string, string[]> = {};
  for (const label of ["Entity", "Evidence", "Chunk", "SourceVersion", "SourceCountWitness"]) {
    const rows = await graph.store.matchNodes(graph.namespace, label, {});
    const kept = rows.map((row) => Object.entries(row).filter(([k]) => k !== "ns" && !/_at$|^history|^id_key/.test(k)));
    out[label] = kept.map((row) => JSON.stringify(row.sort(([a], [b]) => (a < b ? -1 : 1)))).sort();
  }
  const relations = (await graph.relations.list({ limit: 500 })).items;
  out.relations = relations.map((r) => JSON.stringify([r.id, r.revision, r.properties, r.source_count])).sort();
  return out;
}

/** Note the calls of some store methods, on the store and on the writer that its transactions hand out. */
function watch(graph: SelfGraph, notes: Record<string, (...args: never[]) => unknown>): void {
  type Methods = Record<string, ((...args: never[]) => Promise<unknown>) | undefined>;
  const wrap = (runner: Methods) => {
    for (const [name, note] of Object.entries(notes)) {
      const real = runner[name]?.bind(runner);
      runner[name] = async (...args) => {
        note(...args);
        return real?.(...args);
      };
    }
  };
  const store = graph.store;
  const write = store.transaction.bind(store);
  wrap(store as unknown as Methods);
  store.transaction = (fn) =>
    write((tx) => {
      if (tx !== store) wrap(tx as unknown as Methods);
      return fn(tx);
    });
}

await forEachStore("insert.text with facts later", (spec: StoreSpec) => {
  const fresh = freshGraphs(spec, "facts_later");
  const ends = async (graph: SelfGraph) => (await graph.relations.list()).items.map((r) => r.to_entity);
  const beside = (graph: SelfGraph, options: SelfGraphOptions = {}) =>
    new SelfGraph(graph.store, { namespace: graph.namespace, ...options });

  it("finds the text at once, and a later build gives the graph of a normal insert", async () => {
    const [normal, saved, again] = [fresh(), fresh(), fresh()];
    const texts = [BASE, NEXT, "# Empty\n\n# Full\n\nAcme Corp works with Omar Reed 😀 in Oslo.\n\n# Tail\n"];
    for (const [i, text] of texts.entries()) {
      const options = { source_id: `s${i}`, chunking: "markdown" as const };
      await normal.insert.text(text, options);
      for (const graph of [saved, again]) {
        expect((await graph.insert.text(text, { ...options, facts: "later" })).relations).toEqual([]);
        expect((await graph.search("Reed OR Mara")).hits.length).toBeGreaterThan(0);
      }
      await again.insert.text(text, options);
    }
    expect((await saved.insert.waiting()).map((w) => [w.source_id, w.state])).toEqual([
      ["s0", "waiting"],
      ["s1", "waiting"],
      ["s2", "waiting"],
    ]);
    expect((await saved.insert.buildFacts()).sources.map((s) => s.status)).toEqual(["added", "added", "added"]);
    for (const graph of [saved, again]) {
      expect(await graph.insert.waiting()).toEqual([]);
      expect(await dump(graph)).toEqual(await dump(normal));
    }
  });

  const CHANGES = ["replace", "retire", "erase", "insert"] as const;
  it.each(CHANGES.flatMap((change) => [false, true].map((fails) => [change, fails] as const)))(
    "writes nothing after %s, when its extraction fails: %s",
    async (change, fails) => {
      const graph = fresh({
        extractor: new Counting(async () => {
          const other = beside(graph, { extractor: new Counting() });
          if (change === "replace") {
            await other.insert.text("Fresh leads to Start", { source_id: "a", replace_source: true });
          } else if (change === "insert") await other.insert.text("Alpha leads to Omega", { source_id: "a" });
          else await other.sources[change]("a");
          if (fails) throw new ExtractionError("down");
        }),
      });
      await graph.insert.text("Alpha leads to Omega", { source_id: "a", facts: "later" });
      expect(await graph.insert.buildFacts()).toEqual({ sources: [], warnings: [] });
      expect(await graph.insert.waiting()).toEqual([]);
      await graph.insert.buildFacts();
      const versions = await graph.store.matchNodes(graph.namespace, "SourceVersion", {});
      expect(versions.filter((row) => row.facts_state != null || row.incomplete != null)).toEqual([]);
      expect(await ends(graph)).toEqual({ replace: ["thing:start"], insert: ["thing:omega"] }[change as string] ?? []);
    },
  );

  it("cuts a long error between characters, as Python does", async () => {
    const fail = async () => {
      throw new ExtractionError(`a${"\u{1f600}".repeat(290)}`);
    };
    const graph = fresh({ extractor: new Counting(fail) });
    await graph.insert.text("Alpha", { source_id: "a", facts: "later" });
    await graph.insert.buildFacts();
    const [source] = await graph.insert.waiting();
    expect(source!.error).toBe(`ExtractionError: a${"\u{1f600}".repeat(279)}...`);
  });

  it("leaves a source alone in the cleanup that it does not hold", async () => {
    const graph = fresh();
    for (const id of ["a", "b"]) await graph.insert.text(BASE, { source_id: id, facts: "later" });
    await graph.sources.retire("a");
    const held = (await graph.sources.get("a"))!.id;
    const store = graph.store as unknown as { lockKeys?: (ns: string, keys: string[]) => Promise<void> };
    store.lockKeys = async (_ns, keys) => {
      if (keys.length === 1 && keys[0] === held) await graph.sources.retire("b");
    };
    for (const left of [["b"], []]) {
      await clearSettled(graph.store, graph.namespace);
      const rows = await waitingVersions(graph.store, graph.namespace, true);
      expect(rows.map((row) => row.source_id)).toEqual(left);
    }
  });

  it("holds a source during every insert, as a build does", async () => {
    const graph = fresh();
    const held: string[] = [];
    watch(graph, { lockKeys: (_ns: string, keys: string[]) => held.push(...keys) });
    await graph.insert.text(BASE, { source_id: "a" });
    expect(held).toContain((await graph.sources.get("a"))!.id);
  });

  it("lists every waiting text while another build shortens the list", async () => {
    const graph = fresh();
    await graph.insert.text(BASE, { source_id: "a", facts: "later" });
    const store = graph.store;
    const read = store.matchNodes.bind(store);
    const [row] = await read(graph.namespace, "SourceVersion", {});
    let rows = Array.from({ length: 1001 }, (_, i) => ({ ...row, id: `sv:${String(i).padStart(4, "0")}` }));
    store.matchNodes = async (ns, label, options = {}) => {
      if (!options.any_of) return read(ns, label, options);
      const { id_gt = null, skip = 0, limit = 1000 } = options;
      const page = rows.filter(({ id }) => id_gt === null || id > id_gt).slice(skip, skip + limit);
      rows = rows.slice(1);
      return page;
    };
    expect((await graph.insert.waiting()).at(-1)!.source_version).toBe("sv:1000");
  });

  it("marks a failed source once and builds it again only when asked", async () => {
    const extractor = new Counting(async (text) => {
      if (text.startsWith("Bad")) throw new ExtractionError("model said no");
    });
    const graph = fresh({ extractor });
    for (const name of ["Bad", "Good"]) {
      await graph.insert.text(`${name} leads to End`, { source_id: name, facts: "later" });
    }
    const done = await graph.insert.buildFacts();
    expect(done.sources.map((s) => [s.source_id, s.status])).toEqual([
      ["Bad", "failed"],
      ["Good", "added"],
    ]);
    expect(await graph.insert.waiting()).toMatchObject([{ state: "failed", error: expect.stringMatching(/said no/) }]);
    await graph.insert.text("Bad leads to End", { source_id: "Bad", facts: "later" });
    expect((await graph.insert.buildFacts()).sources).toEqual([]);
    expect(extractor.calls).toBe(2);
    extractor.before = async () => null;
    expect((await graph.insert.buildFacts({ retry_failed: true })).sources).toHaveLength(1);
    expect(await graph.insert.waiting()).toEqual([]);
  });

  it("lists why a part of a text failed", async () => {
    const message = `chunk 1 failed: bad key ${KEY} ${"x".repeat(400)}`;
    const partial = { code: "extraction_partial_failure", message, chunk_id: "c1", source_id: null, merge_id: null };
    const extractor = Object.assign(new Counting(), { popWarnings: () => [partial] });
    const graph = fresh({ extractor: extractor as Extractor });
    await graph.insert.text("Alpha leads to Omega", { source_id: "a", facts: "later" });
    expect((await graph.insert.buildFacts()).sources.map((s) => s.status)).toEqual(["failed"]);
    const [row] = await graph.insert.waiting();
    expect(row!.error).toMatch(/^ExtractionError: chunk 1 failed: bad key \[redacted\]/);
    expect([row!.state, row!.error!.length]).toEqual(["failed", 300]);
  });

  it("stops at an error every source would hit", async () => {
    const extractor = new Counting(async () => {
      throw new ExtractionError("no key", { code: "llm_auth_failed" });
    });
    const graph = fresh({ extractor });
    for (const i of [0, 1]) await graph.insert.text(`Item${i} is End`, { source_id: `s${i}`, facts: "later" });
    await expect(graph.insert.buildFacts()).rejects.toThrow("no key");
    expect(extractor.calls).toBe(1);
    expect((await graph.insert.waiting()).map((w) => w.state)).toEqual(["waiting", "waiting"]);
  });

  it("does not let an older saved text override a newer fact", async () => {
    const schema = {
      entities: [{ name: "Thing" }],
      relations: [{ type: "LEADS_TO", from: { types: ["Thing"], max_count: 1 } }],
    };
    const graph = fresh({ extractor: new Counting(), schema, contradiction: "supersede" });
    await graph.insert.text("Team leads to Oslo", { source_id: "old", facts: "later" });
    await graph.insert.text("Team leads to Rome", { source_id: "new" });
    await graph.insert.buildFacts();
    expect(await ends(graph)).toEqual(["thing:rome"]);
    await graph.sources.retire("new");
    expect(await ends(graph)).toEqual(["thing:oslo"]);
  });

  it("starts a late fact when it is built, or at the date of the save", async () => {
    const graph = fresh({ extractor: new Counting() });
    await graph.insert.text("Alpha leads to Omega", { source_id: "a", facts: "later" });
    for (const event_time of ["2023-05-06", "2024-01-02"]) {
      await graph.insert.text("Beta leads to Gamma", { source_id: "b", facts: "later", event_time });
    }
    const [undated, dated] = (await graph.insert.buildFacts()).sources.map((s) => s.result!.relations[0]!);
    expect(undated!.event_time).toBeNull();
    expect(dated!.event_time).toEqual(new Date("2024-01-02T00:00:00Z"));
  });

  it.each([
    [false, ""],
    [false, `${"x".repeat(230)} `],
    [["corp-[0-9]+"], ""],
  ])("never stores a secret in an error (redact %j)", async (redact, before) => {
    const extractor = new Counting(async () => {
      throw new Error(`${before}bad key ${KEY} for corp-12345`);
    });
    const graph = fresh({ extractor, redact });
    await graph.insert.text("Bad leads to End", { source_id: "a", facts: "later" });
    const { warnings } = await graph.insert.buildFacts();
    const [failed] = await graph.insert.waiting();
    const rows = await graph.store.matchNodes(graph.namespace, "SourceVersion", {});
    for (const shown of [warnings[0]!.message, failed!.error!, JSON.stringify(rows)]) {
      expect(shown).toContain("bad key [redacted]");
      expect(shown).not.toContain("sk-");
      if (!before) expect(shown.includes("corp-12345")).toBe(redact === false);
    }
  });

  it("leaves no text without its mark when a save stops part way", async () => {
    for (let stop = 1; stop < 20; stop++) {
      const graph = fresh();
      await graph.initialize();
      const store = graph.store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      let writes = 0;
      for (const name of ["upsertNode", "upsertNodes", "createEdges"]) {
        const write = store[name]!.bind(store);
        store[name] = async (...args) => {
          if (++writes === stop) throw new Error("stopped");
          return write(...args);
        };
      }
      store.holdWrites = () => expect.unreachable("the source is not new or has no facts yet");
      const options = { source_id: "a", replace_source: true, facts: "later" } as const;
      await graph.insert.text(BASE, options).catch((error) => expect(error.message).toContain("stopped"));
      const rows = await graph.store.matchNodes(graph.namespace, "SourceVersion", {});
      expect(rows.filter((row) => row.facts_state !== "waiting")).toEqual([]);
      writes += stop;
      await graph.insert.text(BASE, options);
      expect((await graph.insert.waiting()).map((w) => w.state)).toEqual(["waiting"]);
      await graph.insert.text(BASE, { ...options, facts: {} });
      expect(await graph.insert.waiting()).toEqual([]);
    }
  });

  const facts = {
    entities: ["Mara Lind", "Zurich"].map((name) => ({ type: "Thing", name })),
    relations: [{ from_entity: "thing:mara-lind", type: "KNOWS", to_entity: "thing:zurich" }],
  };
  const states = async (graph: SelfGraph) => (await graph.insert.waiting()).map((w) => [w.source_id, w.state]);

  it.each(["extracted", "given", "waiting", "replaced", "erased"])(
    "brings a text back when saved again: %s",
    async (was) => {
      const [graph, normal] = [fresh(), fresh()];
      const given = { given: facts, waiting: "later" as const }[was];
      await graph.insert.text(BASE, { source_id: "a", ...(given && { facts: given }) });
      if (was === "replaced") {
        await graph.insert.text(NEXT, { source_id: "a", replace_source: true });
        await normal.insert.text(NEXT, { source_id: "a" });
      } else await graph.sources[was === "erased" ? "erase" : "retire"]("a");
      await graph.insert.text(BASE, { source_id: "a", facts: "later" });
      expect(await states(graph)).toEqual([["a", "waiting"]]);
      expect((await graph.sources.get("a"))!.retired_at).toBeNull();
      expect((await graph.search("Mara Lind owns")).hits.map((hit) => hit.passage?.text)).toContain(BASE);
      for (const g of [graph, normal]) await g.insert.text(BASE, { source_id: "a" });
      const found = [graph, normal].map(async (g) =>
        (await g.relations.list()).items.map((r) => `${r.id} ${r.source_count}`).sort(),
      );
      expect(await found[0]).toEqual(await found[1]);
      expect(await states(graph)).toEqual([]);
    },
  );

  it("builds a source that came back, and nothing for one that is retired", async () => {
    const extractor = new Counting();
    const graph = fresh({ extractor });
    const save = () => graph.insert.text("Alpha leads to Omega", { source_id: "a", facts: "later" });
    await save();
    await graph.sources.retire("a");
    expect((await graph.insert.buildFacts()).sources).toEqual([]);
    for (let round = 1; round < 3; round++) {
      await save();
      expect((await graph.insert.buildFacts()).sources.map((s) => s.status)).toEqual(["added"]);
      expect([extractor.calls, await ends(graph)]).toEqual([round, ["thing:omega"]]);
      await graph.sources.retire("a");
      expect(await ends(graph)).toEqual([]);
    }
  });

  it.each([
    [facts, false],
    [facts, true],
    [undefined, true],
  ])("does not save a text again that has its facts: %#", async (given, replace_source) => {
    const [graph, options] = [fresh(), { source_id: "a", replace_source }];
    await graph.insert.text(BASE, { ...options, facts: given });
    const before = await dump(graph);
    const again = await graph.insert.text(BASE, { ...options, facts: "later" });
    expect(again.warnings.map((w) => w.code)).toEqual(["source_unchanged"]);
    expect([await dump(graph), await states(graph)]).toEqual([before, []]);
    for (const other of [{ metadata: { k: 1 } }, { event_time: "2024-01-01" }, { force: true }]) {
      await graph.insert.text(BASE, { ...options, ...other, facts: "later" });
      expect(await states(graph)).toEqual([["a", "waiting"]]);
      await graph.insert.text(BASE, { ...options, facts: given });
    }
  });

  it("drops what a text synced again no longer yields", async () => {
    const cases: [InsertTextOptions & { text?: string }, string[]][] = [
      [{}, ["thing:beta"]],
      [{ text: "More text" }, ["thing:beta", "thing:gamma"]],
      [{ facts }, ["thing:zurich"]],
      [{ facts, replace_source: true, restate: false }, ["thing:omega", "thing:zurich"]],
    ];
    for (const [{ text, ...then }, kept] of cases) {
      for (const change of [{ force: true }, { metadata: { a: { k: 1 } } }]) {
        for (const failed of [false, true]) {
          let [says, broken] = ["Omega", false];
          const extract = async (document: { text: string }) => {
            if (broken) throw new ExtractionError("model is down");
            return new Counting().extract({ text: `Alpha ${document.text.startsWith("More") ? "Gamma" : says}` });
          };
          const graph = fresh({ extractor: { extract } });
          await graph.insert.sync({ a: BASE });
          await graph.insert.sync({ a: BASE }, { ...change, facts: "later" });
          [says, broken] = ["Beta", failed];
          if (failed) await graph.insert.buildFacts();
          broken = false;
          if (text || then.facts) await graph.insert.text(text ?? BASE, { source_id: "a", ...then });
          await graph.insert.buildFacts({ retry_failed: true });
          expect([(await ends(graph)).sort(), await graph.insert.waiting()]).toEqual([kept, []]);
        }
      }
    }
  });

  it("lets a text without facts wait, whatever its chunking was", async () => {
    const graph = fresh();
    await graph.insert.text(BASE, { source_id: "empty", facts: {} });
    await graph.insert.text(BASE, { source_id: "off", extraction: "off" });
    await graph.insert.facts(facts, { source_id: "apart" });
    for (const source_id of ["empty", "off", "apart"])
      await graph.insert.text(BASE, { source_id, facts: "later", chunking: "markdown" });
    expect(await states(graph)).toEqual(["empty", "off", "apart"].map((id) => [id, "waiting"]));
  });

  it("leaves given facts alone in a sync, and brings a retired source back", async () => {
    const graph = fresh();
    await graph.insert.text(BASE, { source_id: "a", facts });
    await graph.insert.text(BASE, { source_id: "b" });
    await graph.sources.retire("b");
    const { sources } = await graph.insert.sync({ a: BASE, b: BASE }, { facts: "later" });
    expect(sources.map((s) => `${s.source_id} ${s.status}`)).toEqual(["a unchanged", "b added"]);
    expect(await states(graph)).toEqual([["b", "waiting"]]);
  });

  it("moves a renamed file with its facts, and saves a waiting one again", async () => {
    const extractor = new Counting();
    const graph = fresh({ extractor });
    const options = { folder: "notes", remove_missing: true, facts: "later" } as const;
    const sync = async (name: string) => {
      const { sources } = await graph.insert.sync({ [name]: "Alpha leads to Omega" }, options);
      return sources.map((s) => `${s.source_id} ${s.status}`);
    };
    await sync("a");
    expect(await sync("b")).toEqual(["a removed", "b added"]);
    expect((await graph.insert.waiting()).map((w) => w.source_id)).toEqual(["b"]);
    await graph.insert.buildFacts();
    expect(await sync("c")).toEqual(["c moved"]);
    expect([extractor.calls, await ends(graph), await graph.insert.waiting()]).toEqual([1, ["thing:omega"], []]);
  });

  it("refuses options the build would lose", async () => {
    const graph = fresh();
    for (const options of [
      { facts: "later", resolver: "exact" },
      { facts: "later", extraction: "regex" },
      { facts: "soon" },
    ]) {
      const call = graph.insert.text("a", { source_id: "a", ...options } as never);
      await expect(call).rejects.toThrow(expect.objectContaining({ field: "facts" }));
    }
    await expect(fresh({ extraction: "off" }).insert.buildFacts()).rejects.toThrow(ValidationError);
    const none = graph.insert.buildFacts({ at_once: 0 });
    await expect(none).rejects.toThrow(expect.objectContaining({ code: "invalid_argument", field: "at_once" }));
  });

  const save = async (graph: SelfGraph, count: number) => {
    for (let i = 0; i < count; i++) {
      await graph.insert.text(`Item ${i} is here`, { source_id: `s${i}`, facts: "later" });
    }
  };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const schema = {
    entities: [{ name: "Person" }, { name: "Product" }, { name: "Project" }],
    relations: [{ type: "OWNS", from: { types: ["Person"] }, to: { types: ["Product"] } }],
  };
  /** Answers slowest for the first text, the only one that says Atlas is a project. */
  const atlas = () => {
    const count = { running: 0, most: 0 };
    const llm: LLMClient = {
      generate: async ({ user, output }) => {
        const kind = Object.keys((output as unknown as { shape: object }).shape)[0]!;
        const number = user.split("Item ").at(-1)!.split(" ")[0];
        if (kind === "entities") count.most = Math.max(count.most, ++count.running);
        await sleep(number === "0" ? 300 : 20);
        if (kind === "entities") count.running--;
        const entities = [{ type: "Person", name: `Owner ${number}` }];
        if (number === "0") entities.push({ type: "Project", name: "Atlas" });
        const relations = [{ from_name: `Owner ${number}`, type: "OWNS", to_name: "Atlas" }];
        return output.parse({ [kind]: { entities, relations }[kind] ?? [] });
      },
    };
    return { llm, count };
  };

  it.each([false, true])("extracts several texts at once and gives the serial graph, schema %s", async (typed) => {
    const graphs = [];
    for (const at_once of [1, 4]) {
      const { llm, count } = atlas();
      const graph = fresh({ llm, ...(typed && { schema }) });
      await save(graph, 8);
      const done = await graph.insert.buildFacts({ at_once });
      expect(done.sources.map((s) => s.source_id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7].map((i) => `s${i}`));
      expect(count.most > 1).toBe(at_once > 1);
      expect(count.most).toBeLessThanOrEqual(at_once);
      graphs.push(await dump(graph));
    }
    expect(graphs[0]).toEqual(graphs[1]);
  });

  it("writes the graph of one build when two run at once", async () => {
    const graphs = [];
    for (const builders of [1, 2]) {
      const options = { llm: atlas().llm, schema };
      const graph = fresh(options);
      await save(graph, 8);
      const builds = Array.from({ length: builders }, () => beside(graph, options).insert.buildFacts({ at_once: 2 }));
      const done = await Promise.all(builds);
      expect(done.flatMap((result) => result.sources)).toHaveLength(8);
      const codes = done.flatMap((result) => result.warnings.map((w) => w.code));
      expect(codes.filter((code) => code === "facts_claimed")).toHaveLength(builders - 1);
      expect(new Set((await graph.relations.list()).items.map((r) => r.to_entity))).toEqual(new Set(["project:atlas"]));
      graphs.push(await dump(graph));
    }
    expect(graphs[0]).toEqual(graphs[1]);
  });

  it("extracts each source once when two builds run", async () => {
    const extractor = new Counting(() => sleep(30));
    const graph = fresh({ extractor });
    await save(graph, 12);
    const builds = [graph, beside(graph, { extractor })].map((g) => g.insert.buildFacts({ at_once: 2 }));
    const done = await Promise.all(builds);
    expect(extractor.calls).toBe(12);
    expect(done.flatMap((result) => result.sources)).toHaveLength(12);
  });

  it("leaves a claimed source to its build until the claim ends, and writes nothing after losing it", async () => {
    let takeOver = async (): Promise<unknown> => null;
    const slow = fresh({ extractor: new Counting(() => takeOver()) });
    const fast = beside(slow, { extractor: new Counting() });
    await save(slow, 1);
    const real = Date.now;
    const seen: unknown[] = [];
    takeOver = async () => {
      const { sources, warnings } = await fast.insert.buildFacts();
      const [row] = await slow.store.matchNodes(slow.namespace, "SourceVersion", {});
      const until = new Date(row!.facts_claimed_until as string).toISOString().slice(0, 23);
      seen.push(sources, warnings.length, warnings[0]?.code, warnings[0]?.source_id);
      seen.push(warnings[0]?.message.includes(`until ${until}`));
      vi.useFakeTimers({ now: real() + 11 * 60_000, toFake: ["Date"] });
      seen.push((await fast.insert.buildFacts()).sources.length);
    };
    try {
      expect((await slow.insert.buildFacts()).sources).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
    expect(seen).toEqual([[], 1, "facts_claimed", "s0", true, 1]);
    expect(await slow.insert.waiting()).toEqual([]);
  });

  it("stops at a source another build took over or tries again", async () => {
    let broken = true;
    const inner = { run: async (_: string): Promise<unknown> => null };
    const graph = fresh({
      extractor: new Counting(async (text) => {
        if (broken && text.startsWith("Item 0")) throw new ExtractionError("cannot read this one");
        await inner.run(text);
      }),
    });
    await save(graph, 1);
    await graph.insert.buildFacts();
    await save(graph, 3);
    broken = false;
    const stopped = { sources: [], warnings: [expect.objectContaining({ code: "facts_claimed", source_id: "s0" })] };
    const plain = beside(graph, { extractor: new Counting() });
    inner.run = async (text) => text.startsWith("Item 0") && expect(await plain.insert.buildFacts()).toEqual(stopped);
    const done = (await graph.insert.buildFacts({ retry_failed: true })).sources;
    expect(done.map((source) => source.status)).toEqual(["added", "added", "added"]);

    const slow = fresh({ extractor: new Counting((text) => inner.run(text)) });
    await save(slow, 3);
    inner.run = async (text) => {
      if (!text.startsWith("Item 0")) return;
      const [row] = (await slow.store.matchNodes(slow.namespace, "SourceVersion", {})).filter(
        (version) => version.source_id === "s0",
      );
      const taken = { ...row!, facts_claim: "another" };
      await slow.store.upsertNodes(slow.namespace, "SourceVersion", [[row!.id as string, taken]]);
    };
    expect(await slow.insert.buildFacts({ at_once: 2 })).toEqual(stopped);
    expect([(await states(slow)).length, await ends(slow)]).toEqual([3, []]);
  });

  it("reaches every failed source with retry_failed", async () => {
    let broken = 4;
    const extractor = new Counting(async (text) => {
      if (Number(text.split(" ")[1]) < broken) throw new ExtractionError("cannot read this one");
    });
    const graph = fresh({ extractor });
    await save(graph, 4);
    expect((await graph.insert.buildFacts()).warnings.at(-1)!.code).toBe("build_stopped");
    await graph.insert.buildFacts();
    broken = 3;
    const done = await graph.insert.buildFacts({ retry_failed: true });
    expect(done.sources.map((s) => s.status)).toEqual(["failed", "failed", "failed", "added"]);
    expect(done.warnings.map((w) => w.code)).toEqual(Array(3).fill("facts_failed"));
  });

  it("ends the running extractions before a stopped build gives its claims back", async () => {
    let running = 0;
    const extractor = new Counting(async (text) => {
      if (text.startsWith("Item 0")) throw new ExtractionError("no key", { code: "llm_auth_failed" });
      running++;
      await sleep(50);
      running--;
    });
    const graph = fresh({ extractor });
    await save(graph, 3);
    await expect(graph.insert.buildFacts({ at_once: 3 })).rejects.toThrow("no key");
    expect([extractor.calls, running]).toEqual([3, 0]);
  });

  it.each([
    [1, 3],
    [8, 8],
  ])("stops after three failures in a row, %i at once", async (at_once, calls) => {
    const extractor = new Counting(async () => {
      await sleep(10);
      throw new ExtractionError("provider is down");
    });
    const graph = fresh({ extractor });
    await save(graph, 20);
    const done = await graph.insert.buildFacts({ at_once });
    expect(extractor.calls).toBe(calls);
    expect(done.warnings.map((w) => w.code)).toEqual([...Array(3).fill("facts_failed"), "build_stopped"]);
    expect((await graph.insert.waiting()).filter((w) => w.state === "waiting")).toHaveLength(17);
    extractor.before = async () => null;
    expect((await graph.insert.buildFacts({ at_once })).sources).toHaveLength(17);
  });

  it.each([1, 8])("does not stop after three failures with nothing left to build, %i at once", async (at_once) => {
    const fail = async () => {
      throw new ExtractionError("provider is down");
    };
    const graph = fresh({ extractor: new Counting(fail) });
    await save(graph, 3);
    const done = await graph.insert.buildFacts({ at_once });
    expect(done.warnings.map((w) => w.code)).toEqual(Array(3).fill("facts_failed"));
  });

  it("reads no more evidence in a build when more texts name the same fact", async () => {
    const [read, counts]: [number[], unknown[]] = [[], []];
    for (const [size, facts] of [
      [40, "later"],
      [80, "later"],
      [80, null],
    ] as const) {
      const graph = fresh({ extractor: new Counting() });
      const text = (i: number) => `Alpha note ${i} Omega`;
      await graph.insert.sync(Object.fromEntries(Array.from({ length: size }, (_, i) => [String(i), text(i)])));
      for (let i = size; i < size + 3; i++) await graph.insert.text(text(i), { source_id: String(i), facts });
      const real = graph.store.matchNodes.bind(graph.store);
      let rows = 0;
      graph.store.matchNodes = async (ns, label, options) => {
        const found = await real(ns, label, options);
        if (label === "Evidence") rows += found.length;
        return found;
      };
      if (facts) await graph.insert.buildFacts();
      graph.store.matchNodes = real;
      read.push(rows);
      const stored = await real(graph.namespace, "SourceCountWitness", {});
      counts.push(stored.map((row) => `${row.target_id} ${row.count}`).sort());
    }
    expect(read[0]).toBe(read[1]);
    expect(read[0]).toBeGreaterThan(0);
    expect(counts[1]).toEqual(counts[2]);
    expect(counts[1]).not.toEqual([]);
  });
});
