import { expect, it, vi } from "vitest";

import { type Extractor, type LLMClient, SelfGraph, type SyncResult } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const failing = vi.hoisted(() => ({ op: null as string | null }));

vi.mock("../src/ops.js", async (original) => {
  const ops = await original<typeof import("../src/ops.js")>();
  /**
   * Wrap an ops write so it throws while failing.op names it.
   *
   * @param name (string): the ops function name.
   * @param fn ((...args: A) => Promise<R>): the real function.
   * @return ((...args: A) => Promise<R>): the wrapped function.
   */
  function crashing<A extends unknown[], R>(name: string, fn: (...args: A) => Promise<R>) {
    return (...args: A): Promise<R> =>
      failing.op === name ? Promise.reject(new Error("crash mid-write")) : fn(...args);
  }
  return {
    ...ops,
    upsertRelations: crashing("upsertRelations", ops.upsertRelations),
    upsertPreferences: crashing("upsertPreferences", ops.upsertPreferences),
  };
});

/**
 * Run a sync while one ops write throws.
 *
 * @param run (() => Promise<SyncResult>): the sync.
 * @param op (string): the ops function that throws.
 * @return (Promise<SyncResult>): the sync result.
 */
async function crashDuring(run: () => Promise<SyncResult>, op: string): Promise<SyncResult> {
  failing.op = op;
  try {
    return await run();
  } finally {
    failing.op = null;
  }
}

/**
 * An extractor that counts its calls and reads one "from TYPE to" relation per line, between Thing entities.
 *
 * @return (Extractor & { calls: number }): the extractor.
 */
function countingExtractor(): Extractor & { calls: number } {
  const extractor = {
    calls: 0,
    extract: async (document: { text: string }) => {
      extractor.calls += 1;
      const entities = new Map<string, { type: string; name: string }>();
      const relations: Array<{ from_entity: string; type: string; to_entity: string }> = [];
      for (const line of document.text.split("\n")) {
        const [a, rtype, b] = line.split(" ") as [string, string, string];
        for (const name of [a, b]) entities.set(name, { type: "Thing", name });
        relations.push({ from_entity: `thing:${a}`, type: rtype, to_entity: `thing:${b}` });
      }
      return { entities: [...entities.values()], relations };
    },
  };
  return extractor;
}

/**
 * An LLM that counts its calls and reads Ann Lee WORKS_AT Acme Corp from any text.
 *
 * @return (LLMClient & { calls: number }): the client.
 */
function extractingLlm(): LLMClient & { calls: number } {
  const llm = {
    calls: 0,
    async generate({ output }: { output: unknown }) {
      llm.calls += 1;
      const fields = (output as { shape: Record<string, unknown> }).shape;
      if ("entities" in fields) {
        const entities = [
          { type: "Person", name: "Ann Lee", aliases: [] },
          { type: "Company", name: "Acme Corp", aliases: [] },
        ];
        return { entities } as never;
      }
      if ("relations" in fields) {
        const relations = [{ from_name: "Ann Lee", type: "WORKS_AT", to_name: "Acme Corp", properties: {} }];
        return { relations } as never;
      }
      return ("preferences" in fields ? { preferences: [] } : { decisions: [] }) as never;
    },
  };
  return llm;
}

const statuses = (result: SyncResult) => Object.fromEntries(result.sources.map((s) => [s.source_id, s.status]));

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "sync");

  it.skipIf(spec.transactional)("counts exactly after a restore stopped after its version marks", async () => {
    const g = open({ extractor: countingExtractor() });
    const files = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`${i}.md`, "ann KNOWS bob"]));
    await g.insert.sync({ ...files, "a.md": "ann KNOWS bob" });
    await g.insert.sync({ "a.md": "" });
    await g.insert.sync({ "new.md": "ann KNOWS bob" });
    expect((await g.entities.get("thing:ann"))!.source_count).toBe(18);
    const original = g.store.upsertNodes.bind(g.store);
    const spy = vi.spyOn(g.store, "upsertNodes").mockImplementation(async (ns, label, rows, options) => {
      await original(ns, label, rows, options);
      if (label !== "SourceVersion" || !rows.some(([, props]) => props.replaced_by === null)) return;
      spy.mockRestore();
      throw new Error("connection lost");
    });
    await g.insert.sync({ "a.md": "ann KNOWS bob" }).catch(() => undefined);
    spy.mockRestore();
    await g.insert.sync({ "other.md": "ann KNOWS bob" });
    expect((await g.entities.get("thing:ann"))!.source_count).toBe(20);
    const witness = await g.store.matchNodes(g.namespace, "SourceCountWitness", { equals: { target_id: "thing:ann" } });
    expect(witness.map((w) => w.count)).toEqual([20]);
  });

  it("still quotes a removed source in an as_of read from before the removal", async () => {
    const g = open({ extractor: countingExtractor() });
    const first = await g.insert.sync({ "a.md": "ann KNOWS bob" });
    const then = first.sources[0]!.result!.created_at;
    await g.insert.sync({ "a.md": "" });
    expect((await g.entities.get("thing:ann"))!.source_count).toBe(0);
    const quoted = async (opts = {}) =>
      (await g.retrieve(null, { entity_ids: ["thing:ann"], ...opts })).context.includes("SOURCE | ann KNOWS bob");
    expect([await quoted({ as_of: then }), await quoted({ known_at: then }), await quoted()]).toEqual([
      true,
      true,
      false,
    ]);
  });

  it("extracts a source with a failed chunk again on the next sync", async () => {
    let failing = true;
    const llm: LLMClient = {
      async generate({ user, output }) {
        const [field] = Object.keys((output as unknown as { shape: object }).shape);
        if (field !== "entities") return { [field as string]: [] } as never;
        if (failing && user.includes("Bob")) throw new Error("provider 500");
        return {
          entities: ["Ann", "Bob"].filter((n) => user.includes(n)).map((name) => ({ type: "Person", name })),
        } as never;
      },
    };
    const g = open({ llm });
    const sources = { "notes.md": `${"Ann likes tea. ".repeat(400)}\n\n${"Bob likes coffee. ".repeat(400)}` };
    const first = await g.insert.sync(sources);
    expect(statuses(first)).toEqual({ "notes.md": "added" });
    expect(first.warnings.map((w) => w.code)).toContain("extraction_partial_failure");
    expect((await g.entities.list()).items.map((e) => e.name)).toEqual(["Ann"]);
    expect(statuses(await g.insert.sync(sources))).toEqual({ "notes.md": "updated" });
    failing = false;
    const retried = await g.insert.sync(sources);
    expect(statuses(retried)).toEqual({ "notes.md": "updated" });
    expect(retried.warnings).toEqual([]);
    expect((await g.entities.list()).items.map((e) => e.name).sort()).toEqual(["Ann", "Bob"]);
    expect(statuses(await g.insert.sync(sources))).toEqual({ "notes.md": "unchanged" });
  });

  it("extracts an unchanged text again when the extraction changed", async () => {
    const g = open({ extraction: "regex" });
    const sources = { "a.md": "Ann Lee works at Acme Corp." };
    await g.insert.sync(sources);
    const llm = extractingLlm();
    const upgraded = new SelfGraph(g.store, { namespace: g.namespace, llm });
    const first = await upgraded.insert.sync(sources);
    expect(statuses(first)).toEqual({ "a.md": "updated" });
    const calls = llm.calls;
    expect(calls).toBeGreaterThan(0);
    const relations = (await upgraded.relations.list()).items;
    expect(relations.map((r) => [r.from_entity, r.type, r.to_entity])).toEqual([
      ["person:ann-lee", "WORKS_AT", "company:acme"],
    ]);
    expect(statuses(await upgraded.insert.sync(sources))).toEqual({ "a.md": "unchanged" });
    expect(llm.calls).toBe(calls);
    const guided = await upgraded.insert.sync(sources, { instructions: { entities: "Only people." } });
    expect(statuses(guided)).toEqual({ "a.md": "updated" });
    expect(llm.calls).toBe(2 * calls);
  });

  it("warns once per sync when hosts sync with different extraction settings", async () => {
    const g = open({ extraction: "regex" });
    const sources = { "a.md": "ann KNOWS bob", "b.md": "cid LIKES tea" };
    await g.insert.sync(sources);
    const custom = new SelfGraph(g.store, { namespace: g.namespace, extractor: countingExtractor() });
    const settingsChanged = (result: SyncResult) =>
      result.warnings.filter((w) => w.code === "extraction_settings_changed");
    const down = new SelfGraph(g.store, {
      namespace: g.namespace,
      extractor: {
        extract: async () => {
          throw new Error("provider down");
        },
      },
    });
    const failed = await down.insert.sync(sources);
    expect(statuses(failed)).toEqual({ "a.md": "failed", "b.md": "failed" });
    expect(settingsChanged(failed)).toEqual([]);
    const first = await custom.insert.sync({ ...sources, "c.md": "dan KNOWS eve" });
    expect(statuses(first)).toEqual({ "a.md": "updated", "b.md": "updated", "c.md": "added" });
    expect(settingsChanged(first).map((w) => [w.code, w.source_id ?? null, w.message])).toEqual([
      [
        "extraction_settings_changed",
        null,
        "extracted 2 source(s) with unchanged text again because they were last extracted with tier 'regex' and this sync runs tier 'custom'; hosts that sync one graph with different extraction settings extract it all again on every sync",
      ],
    ]);
    expect(settingsChanged(await custom.insert.sync(sources))).toEqual([]);
    expect(settingsChanged(await g.insert.sync(sources, { force: true }))).toEqual([]);
    const upgraded = new SelfGraph(g.store, { namespace: g.namespace, llm: extractingLlm() });
    await upgraded.insert.sync({ "a.md": "ann KNOWS bob" });
    const back = await custom.insert.sync(sources);
    expect(settingsChanged(back).map((w) => w.message)).toEqual([
      "extracted 2 source(s) with unchanged text again because they were last extracted with tier 'regex' or other chunking or LLM settings and this sync runs tier 'custom'; hosts that sync one graph with different extraction settings extract it all again on every sync",
    ]);
  });

  it("extracts again a re-extraction that failed mid-write", async () => {
    const g = open({ extraction: "regex" });
    await g.insert.sync({ "a.md": "ann KNOWS bob" });
    const custom = new SelfGraph(g.store, { namespace: g.namespace, extractor: countingExtractor() });
    const sync = () => custom.insert.sync({ "a.md": "ann KNOWS bob" });
    expect(statuses(await crashDuring(sync, "upsertRelations"))).toEqual({ "a.md": "failed" });
    expect(statuses(await sync())).toEqual({ "a.md": "updated" });
  });

  const longName = "University of Texas MD Anderson Cancer Center";
  it.each([
    [
      [
        ["Person", "Ann"],
        ["Company", "Acme"],
        ["Organization", "Acme"],
      ],
      "Acme",
      "unresolved extracted entity reference 'Acme': multiple entity types match",
    ],
    [
      [
        ["Person", "Ann"],
        ["Organization", longName],
      ],
      longName,
      `dropped an extracted entity: name '${longName}' has more than 6 words`,
    ],
  ])(
    "keeps the source facts and extracts again after a dropped extracted relation",
    async (entities, target, message) => {
      let reply = {
        entities: [
          ["Person", "Ann"],
          ["Company", "Acme"],
        ],
        target: "Acme",
      };
      const llm: LLMClient = {
        async generate({ output }) {
          const [field] = Object.keys((output as unknown as { shape: object }).shape);
          if (field === "entities")
            return { entities: reply.entities.map(([type, name]) => ({ type, name })) } as never;
          if (field === "relations")
            return { relations: [{ from_entity: "Ann", type: "WORKS_AT", to_entity: reply.target }] } as never;
          return { [field as string]: [] } as never;
        },
      };
      const g = open({ llm });
      const works = (await g.insert.sync({ "notes.md": "Ann works at Acme." })).sources[0]!.result!.relations[0]!.id;
      reply = { entities, target };
      const sources = { "notes.md": "Ann works at Acme. More about where Ann works." };
      const edited = await g.insert.sync(sources);
      expect(edited.warnings.map((w) => [w.code, w.message])).toEqual([["extraction_partial_failure", message]]);
      expect(edited.warnings[0]!.chunk_id).not.toBeNull();
      expect(edited.sources[0]!.source_diff!.retired).toEqual([]);
      expect((await g.relations.list()).items.map((r) => r.id)).toEqual([works]);
      expect(statuses(await g.insert.sync(sources))).toEqual({ "notes.md": "updated" });
    },
  );

  it.each([
    [[["Organization", longName]]],
    [
      [
        ["Company", "Acme"],
        ["Organization", "Acme"],
      ],
    ],
  ])("keeps only the facts of the entities a dropped extracted relation names", async (dropped) => {
    const people = [
      ["Person", "Ann"],
      ["Person", "Bob"],
      ["Person", "Cy"],
    ];
    let reply = {
      entities: [...people, ["Company", "Acme"]],
      relations: [
        ["Ann", "WORKS_AT", "Acme"],
        ["Bob", "KNOWS", "Cy"],
      ],
    };
    const llm: LLMClient = {
      async generate({ output }) {
        const [field] = Object.keys((output as unknown as { shape: object }).shape);
        if (field === "entities") return { entities: reply.entities.map(([type, name]) => ({ type, name })) } as never;
        if (field === "relations")
          return {
            relations: reply.relations.map(([from_entity, type, to_entity]) => ({ from_entity, type, to_entity })),
          } as never;
        return { [field as string]: [] } as never;
      },
    };
    const g = open({ llm });
    const first = await g.insert.sync({ "notes.md": "Ann works at Acme. Bob knows Cy." });
    const works = first.sources[0]!.result!.relations.find((r) => r.type === "WORKS_AT")!.id;
    const target = dropped[0]![1]!;
    reply = { entities: [people[0]!, ...dropped], relations: [["Ann", "WORKS_AT", target]] };
    for (let i = 0; i < 2; i++) {
      const edited = await g.insert.sync({ "notes.md": `Ann works at ${target}.` });
      expect(edited.sources[0]!.status).toBe("updated");
      expect((await g.relations.list()).items.map((r) => r.id)).toEqual([works]);
    }
    reply = { entities: [people[0]!], relations: [] };
    const gone = await g.insert.sync({ "notes.md": "Ann." });
    expect(gone.sources[0]!.source_diff!.retired).toEqual([works]);
    expect((await g.relations.list()).items).toEqual([]);
  });

  it("keeps the facts of the steps of a dropped extracted decision", async () => {
    const people = [
      ["Person", "Ann"],
      ["Service", "Billing"],
      ["Technology", "Postgres"],
    ];
    let reply = {
      entities: [...people, ["Person", "Bob"], ["Person", "Cy"]],
      relations: [["Bob", "KNOWS", "Cy"]],
      rationale: "Cheaper.",
    };
    const llm: LLMClient = {
      async generate({ output }) {
        const [field] = Object.keys((output as unknown as { shape: object }).shape);
        if (field === "entities") return { entities: reply.entities.map(([type, name]) => ({ type, name })) } as never;
        if (field === "relations")
          return {
            relations: reply.relations.map(([from_entity, type, to_entity]) => ({ from_entity, type, to_entity })),
          } as never;
        const step = { from_entity: "Billing", type: "USES", to_entity: "Postgres" };
        const decision = { title: "Move billing", actor_entity: "Ann", rationale: reply.rationale, steps: [step] };
        return { [field as string]: field === "decisions" ? [decision] : [] } as never;
      },
    };
    const g = open({ llm });
    const first = await g.insert.sync({ "notes.md": "Ann moved Billing to Postgres. Cheaper. Bob knows Cy." });
    const uses = first.sources[0]!.result!.relations.find((r) => r.type === "USES")!.id;
    reply = { entities: people, relations: [], rationale: "Cheaper.\u001bFaster." };
    const edited = await g.insert.sync({ "notes.md": "Ann moved Billing to Postgres. Cheaper. Faster." });
    expect(edited.sources[0]!.status).toBe("updated");
    expect((await g.relations.list()).items.map((r) => r.id)).toEqual([uses]);
  });
}

await forEachStore("sync", suite);
