import { expect, it, vi } from "vitest";
import { type Extractor, type GraphPrimitives, ids, type LLMClient, type SelfGraph, StoreError } from "../src/index.js";
import { jsonIso } from "../src/internal/time.js";
import type { Schema } from "../src/schema.js";
import { asRead, forEachStore, type StoreSpec, worksAt } from "./helpers.js";
import { ACME, annAt, at, current, GLOBEX, insert, instant, PEOPLE, SPEC, temporalGraphs } from "./temporal.js";

function suite(spec: StoreSpec): void {
  const { open, graph } = temporalGraphs(spec);

  it("source backfill preserves newer versions", async () => {
    const g = open();
    const versions = ["Ann lives in Paris.", "Ann lives in Rome.", "Ann lives in Berlin."] as const;
    const insert = (text: string, year: number) =>
      g.insert.text(text, { source_id: "note", event_time: at(year), replace_source: true });
    await insert(versions[0], 2000);
    await insert(versions[2], 2004);
    const before = await instant();
    await insert(versions[1], 2002);

    const quoted = async (options: { as_of?: Date; known_at?: Date } = {}) =>
      (await g.search("Ann lives", { kinds: ["passage"], ...options })).hits.map((hit) => hit.passage?.text);

    expect(await quoted({ as_of: at(2001) })).toEqual([versions[0]]);
    expect(await quoted({ as_of: at(2002) })).toEqual([versions[1]]);
    expect(await quoted({ as_of: at(2003), known_at: before })).toEqual([versions[0]]);
    expect(await quoted({ as_of: at(2004) })).toEqual([versions[2]]);
    expect(await quoted()).toEqual([versions[2]]);

    await insert(versions[1], 2002);
    expect(await quoted({ as_of: at(2003) })).toEqual([versions[1]]);
    expect(await quoted({ as_of: at(2004) })).toEqual([versions[2]]);
    expect(await quoted()).toEqual([versions[2]]);
  });

  it("a backfilled source version keeps its relations in event-time order", async () => {
    const g = open();
    const insert = (company: string, year: number) =>
      g.insert.text(`Ann works at ${company}.`, {
        source_id: "hr",
        event_time: at(year),
        replace_source: true,
        facts: { entities: PEOPLE, relations: [annAt(company.toLowerCase())] },
      });
    await insert("Initech", 1990);
    await insert("Globex", 2004);
    expect((await insert("Acme", 2000)).warnings).toEqual([]);
    const employers = async (as_of?: Date) =>
      (await g.neighbors("person:ann", as_of ? { as_of } : {})).relations.map((r) => r.to_entity);
    expect([
      await employers(at(1995)),
      await employers(at(2001)),
      await employers(at(2005)),
      await employers(),
    ]).toEqual([["company:initech"], ["company:acme"], ["company:globex"], ["company:globex"]]);
  });

  it("restoring an older source version keeps the newer version visible", async () => {
    const g = open();
    const acme = "Ann works at Acme.";
    const globex = "Ann works at Globex.";
    for (const [text, year] of [
      [acme, 2000],
      [globex, 2004],
      [acme, 2002],
    ] as const) {
      await g.insert.text(text, { source_id: "note", event_time: at(year), replace_source: true });
    }
    for (const [year, expected] of [
      [2001, acme],
      [2003, acme],
      [2005, globex],
    ] as const) {
      expect((await g.retrieve("Ann Acme Globex", { as_of: at(year) })).context.split("\n")).toContain(
        "SOURCE | " + expected,
      );
    }
    expect((await g.retrieve("Ann Acme Globex")).context.split("\n")).toContain("SOURCE | " + globex);
  });

  it("source backfill ends at the next restored version start", async () => {
    const g = open();
    const paris = "Ann lives in Paris.";
    const rome = "Ann lives in Rome.";
    const berlin = "Ann lives in Berlin.";
    for (const [text, year] of [
      [paris, 2000],
      [rome, 2004],
      [paris, 2008],
      [paris, 2008],
    ] as const) {
      await g.insert.text(text, { source_id: "note", event_time: at(year), replace_source: true });
    }
    expect((await g.retrieve("Ann Paris Rome")).context.split("\n")).toContain("SOURCE | " + paris);
    const before = await instant();
    await g.insert.text(berlin, { source_id: "note", event_time: at(2006), replace_source: true });
    const old = await g.search("Ann lives", { kinds: ["passage"], as_of: at(2007), known_at: before });
    expect(old.hits.map((hit) => hit.passage?.text)).toEqual([rome]);
    for (const [year, expected] of [
      [2001, paris],
      [2005, rome],
      [2007, berlin],
      [2009, paris],
    ] as const) {
      const result = await g.search("Ann lives", { kinds: ["passage"], as_of: at(year) });
      expect(result.hits.map((hit) => hit.passage?.text)).toEqual([expected]);
    }
  });

  it("a restored source version stays replaced before its restore", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE });
    const berlin = "Ann works at Acme in Berlin.";
    const paris = "Ann works at Acme in Paris.";
    await g.insert.text(berlin, { source_id: "note", event_time: at(2020) });
    await g.insert.text(paris, { source_id: "note", event_time: at(2021), replace_source: true });
    const before = await instant();
    await g.insert.text(berlin, { source_id: "note", replace_source: true });
    const quoted = async (options: { as_of: Date; known_at?: Date }) => {
      const lines = (await g.retrieve("Ann Acme Berlin Paris", options)).context.split("\n");
      return [berlin, paris].filter((line) => lines.includes(`SOURCE | ${line}`));
    };
    expect(await quoted({ as_of: new Date(Date.UTC(2020, 5, 1)) })).toEqual([berlin]);
    expect(await quoted({ as_of: at(2022) })).toEqual([paris]);
    expect(await quoted({ as_of: at(2022), known_at: before })).toEqual([paris]);
    expect(await quoted({ as_of: at(2022), known_at: await instant() })).toEqual([paris]);
    expect(await quoted({ as_of: at(2099) })).toEqual([berlin]);
  });

  it("uncertify in warn mode names only the other relation it contradicts", async () => {
    const g = open({ schema: SPEC, contradiction: "warn" });
    await g.insert.facts({ entities: PEOPLE });
    const acme = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    await g.relations.certify(acme.id, { by: "reviewer" });
    const globex = await g.relations.create("person:ann", "WORKS_AT", "company:globex");
    const result = await g.relations.uncertify(acme.id);
    expect(result.warnings.map((w) => [w.code, w.message])).toEqual([
      [
        "contradiction",
        `relation ${acme.id} contradicts current WORKS_AT relation(s) ${globex.id} at from entity person:ann (max_count 1)`,
      ],
    ]);
  });

  it("known_at shows the certification in force then", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE });
    const rel = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    const first = await g.relations.certify(rel.id, { by: "alice" });
    expect((await g.relations.certify(rel.id, { by: "alice" })).certified_at).toEqual(first.certified_at);
    const alice = await instant();
    await g.relations.certify(rel.id, { by: "bob" });
    const bob = await instant();
    await g.relations.uncertify(rel.id);
    const held = async (known: Date) => {
      const [r] = (await g.retrieve("Ann", { known_at: known })).subgraph.relations;
      return [r!.certified_by, r!.certifications.map((c) => [c.by, c.until === null])];
    };
    expect(await held(alice)).toEqual(["alice", [["alice", true]]]);
    expect(await held(bob)).toEqual([
      "bob",
      [
        ["alice", false],
        ["bob", true],
      ],
    ]);
    expect(await held(await instant())).toEqual([
      null,
      [
        ["alice", false],
        ["bob", false],
      ],
    ]);
  });

  it("an insert that changes a certified relation ends its certification", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE });
    const [rel] = (await g.insert.facts({ relations: [annAt("acme")] })).relations;
    await g.relations.certify(rel!.id, { by: "alice" });
    await g.insert.facts({ relations: [annAt("acme", undefined, { role: "cto" })] });
    const [current, old] = await g.relations.versions(rel!.id);
    expect([current!.certified_by, current!.certifications]).toEqual([null, []]);
    expect([old!.certified_at, old!.certified_by]).toEqual([null, null]);
    expect(old!.certifications.map((c) => [c.by, c.until])).toEqual([["alice", current!.created_at]]);
  });

  it("a failed update keeps the certification until one succeeds", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE });
    const rel = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    const certified = await g.relations.certify(rel.id, { by: "alice" });
    const real = g.store.transaction.bind(g.store);
    const tooLarge = (tx: GraphPrimitives): GraphPrimitives =>
      new Proxy(tx, {
        get: (target, key) => {
          if (key === "checkEdgeWrites") {
            return () => {
              throw new StoreError("value too large");
            };
          }
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    const spy = vi
      .spyOn(g.store, "transaction")
      .mockImplementation(<T>(fn: (tx: GraphPrimitives) => Promise<T>) => real((tx) => fn(tooLarge(tx))));
    await expect(g.relations.update(rel.id, { set_properties: { role: "senior" } })).rejects.toThrow("value too large");
    spy.mockRestore();
    expect(await g.relations.versions(rel.id)).toEqual([asRead(certified)]);
    await g.relations.update(rel.id, { set_properties: { role: "senior" } });
    const [current, old] = await g.relations.versions(rel.id);
    expect(old!.certifications.map((c) => [c.by, c.until])).toEqual([["alice", current!.created_at]]);
  });

  it("known_at counts only the sources recorded by then", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE });
    await g.insert.facts({ relations: [annAt("acme")] } as never, { source_id: "one" });
    const [written] = (await g.relations.list()).items;
    expect(
      (await g.retrieve("Ann", { known_at: written!.created_at })).subgraph.relations.map((r) => r.source_count),
    ).toEqual([1]);
    const learned = await instant();
    await g.insert.facts({ relations: [annAt("acme")] } as never, { source_id: "two" });
    const counts = async (options: object) =>
      (await g.retrieve("Ann", options)).subgraph.relations.map((r) => r.source_count);
    expect(await counts({})).toEqual([2]);
    expect(await counts({ known_at: learned })).toEqual([1]);
  });

  it("relations.get counts the sources known at its known_at", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE });
    const facts = { relations: [annAt("acme")] } as never;
    const id = (await g.insert.facts(facts, { source_id: "one" })).relations[0]!.id;
    const counts = async (options: object = {}) => {
      const near = (await g.neighbors("person:ann", options)).relations.find((r) => r.id === id);
      return [(await g.relations.get(id, options))!.source_count, near!.source_count];
    };
    const withOne = await instant();
    await g.insert.facts(facts, { source_id: "two" });
    expect(await counts({ known_at: withOne })).toEqual([1, 1]);
    expect(await counts()).toEqual([2, 2]);
    const withTwo = await instant();
    await g.sources.retire("two");
    expect(await counts({ known_at: withOne })).toEqual([1, 1]);
    expect(await counts({ known_at: withTwo })).toEqual([2, 2]);
    expect(await counts()).toEqual([1, 1]);
  });

  it("known_at uses historical entity source counts for scoring and results", async () => {
    const g = open();
    const east = { type: "Project", name: "Orchid East" };
    const west = { type: "Project", name: "Orchid West" };
    await g.insert.facts({ entities: [east, west] }, { source_id: "initial" });
    await g.relations.create("project:orchid-east", "NEIGHBOR", "project:orchid-west");
    const cutoff = await instant();
    const before = await g.retrieve("Orchid", { known_at: cutoff, k: 1 });
    expect(before.seeds.map((seed) => seed.id)).toEqual(["project:orchid-east"]);
    await g.insert.facts({ entities: [east, west] }, { source_id: "second" });
    await g.insert.facts({ entities: [east] }, { source_id: "third" });

    expect((await g.retrieve("Orchid", { k: 1 })).seeds[0]!.id).toBe("project:orchid-west");
    const replay = await g.retrieve("Orchid", { known_at: cutoff, k: 1 });
    expect(replay.seeds.map((s) => [s.id, s.score])).toEqual(before.seeds.map((s) => [s.id, s.score]));
    expect(replay.seeds.map((s) => s.entity!.source_count)).toEqual([1]);
    expect(Object.fromEntries(replay.subgraph.entities.map((e) => [e.id, e.source_count]))).toEqual({
      "project:orchid-east": 1,
      "project:orchid-west": 1,
    });
  });

  it("reinserting the same text keeps the version as first stored", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE });
    await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2020) });
    await g.insert.text("Ann joined Acme.", { source_id: "dated", event_time: at(2020) });
    await g.insert.text("Ann joined Acme.", { source_id: "dated", event_time: at(2024) });
    const lines = (await g.retrieve("Ann Acme", { as_of: at(2021) })).context.split("\n");
    expect(lines).toContain("SOURCE | Ann joined Acme.");
  });

  it("known_at quotes an entity passage once its evidence was recorded and a text match once stored", async () => {
    let names = ["Ann"];
    const extractor: Extractor = {
      extract: async () => ({ entities: names.map((name) => ({ type: "Person", name })) }),
    };
    const g = open({ extractor });
    const bob = (await g.entities.create("Bob", "Person")).id;
    await g.insert.text("Ann met Bob.", { source_id: "note" });
    const learned = await instant();
    names = ["Ann", "Bob"];
    await g.insert.text("Ann met Bob.", { source_id: "note", force: true });
    expect((await g.retrieve(null, { entity_ids: [bob] })).context).toContain("Ann met Bob.");
    expect((await g.retrieve(null, { entity_ids: [bob], known_at: learned })).context).not.toContain("Ann met Bob.");
    expect((await g.retrieve("Bob", { known_at: learned })).context).toContain("Ann met Bob.");
  });

  it("a supersede rerun enforces the cap, keeps the newest fact, and warns once per retired relation", async () => {
    for (const order of [1, -1]) {
      const g = await graph();
      const rels = [annAt("acme", 2020), annAt("globex", 2021)];
      if (order < 0) rels.reverse();
      await insert(g, rels);
      const res = await insert(g, rels, "supersede");
      expect(res.warnings.map((w) => w.code)).toEqual([
        order > 0 ? "relation_superseded" : "contradiction_out_of_order",
      ]);
      expect((await g.relations.list()).items.map((r) => r.id)).toEqual([GLOBEX]);
      const [old] = await g.relations.versions(ACME);
      expect([old!.is_current, old!.invalidated_by, old!.invalidated_at]).toEqual([false, GLOBEX, at(2021)]);
    }
    const h = await graph();
    await insert(h, [annAt("acme")]);
    await insert(h, [annAt("globex")]);
    const changed = await insert(h, [annAt("acme", undefined, { r: 1 })], "supersede");
    expect(changed.warnings.map((w) => w.code)).toEqual(["relation_superseded"]);
    expect((await h.relations.list()).items.map((r) => r.id)).toEqual([ACME]);
  });

  it("a retired fact is invalidated by the next newer one", async () => {
    const rels = [annAt("acme", 2019), annAt("initech", 2020), annAt("globex", 2022)];
    const initech = ids.relationId("person:ann", "WORKS_AT", "company:initech");
    const warned = await graph();
    await insert(warned, rels);
    await insert(warned, rels, "supersede");
    const late = await graph("supersede");
    for (const rel of [rels[1]!, rels[2]!, rels[0]!]) await insert(late, [rel]);
    for (const g of [warned, late]) {
      const [acme] = await g.relations.versions(ACME);
      const [mid] = await g.relations.versions(initech);
      expect([acme!.invalidated_by, acme!.invalidated_at]).toEqual([initech, at(2020)]);
      expect([mid!.invalidated_by, mid!.invalidated_at]).toEqual([GLOBEX, at(2022)]);
      const valid = async (when: Date) =>
        new Set((await g.retrieve("Ann", { as_of: when })).subgraph.relations.map((r) => r.id));
      expect(await valid(new Date(Date.UTC(2019, 5, 1)))).toEqual(new Set([ACME]));
      expect(await valid(new Date(Date.UTC(2020, 5, 1)))).toEqual(new Set([initech]));
      expect(await valid(at(2023))).toEqual(new Set([GLOBEX]));
    }
  });

  it("known_at keeps the retirement a late middle fact corrected", async () => {
    const g = await graph("supersede");
    await g.insert.facts({ entities: [{ type: "Company", name: "Initech" }] });
    const acme = await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2020) });
    const initech = await g.relations.create("person:ann", "WORKS_AT", "company:initech", { event_time: at(2024) });
    const learned = await instant();
    const globex = await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2022) });
    const held = async (year: number, options: object = {}) =>
      new Set(
        (await g.retrieve("Ann", { as_of: new Date(Date.UTC(year, 5, 1)), ...options })).subgraph.relations.map(
          (r) => r.id,
        ),
      );
    expect([await held(2021), await held(2023), await held(2025)]).toEqual([
      new Set([acme.id]),
      new Set([globex.id]),
      new Set([initech.id]),
    ]);
    const known = { known_at: learned };
    expect([await held(2021, known), await held(2023, known), await held(2025, known)]).toEqual([
      new Set([acme.id]),
      new Set([acme.id]),
      new Set([initech.id]),
    ]);
    const [fresh, old] = await g.relations.versions(acme.id);
    expect([old!.invalidated_by, fresh!.invalidated_by, fresh!.revision]).toEqual([
      initech.id,
      globex.id,
      old!.revision + 1,
    ]);
  });

  it("correcting an undated relation keeps its effective time", async () => {
    const g = await graph("supersede");
    const start = await instant();
    const acme = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    await g.relations.create("person:ann", "WORKS_AT", "company:initech", {
      event_time: new Date(start.getTime() + 86_400_000),
    });
    const point = await instant();
    const before = await instant();
    const globex = await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: point });
    const after = await instant();

    const held = async (options: object = {}) =>
      new Set((await g.retrieve("Ann", { as_of: point, ...options })).subgraph.relations.map((r) => r.id));
    expect(await held()).toEqual(new Set([globex.id]));
    expect(await held({ known_at: after })).toEqual(new Set([globex.id]));
    expect(await held({ known_at: before })).toEqual(new Set([acme.id]));
    const [fresh, old] = await g.relations.versions(acme.id);
    expect(fresh!.event_time).toEqual(old!.created_at);
    expect(fresh!.created_at).toEqual(fresh!.invalidated_known_at);
    expect([fresh!.invalidated_by, fresh!.invalidated_at]).toEqual([globex.id, point]);
  });

  it("resettling a corrected undated relation keeps its effective time", async () => {
    const g = await graph("supersede");
    const start = await instant();
    const acme = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    const initech = await g.relations.create("person:ann", "WORKS_AT", "company:initech", {
      event_time: new Date(start.getTime() + 172_800_000),
    });
    const point = await instant();
    const globex = await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: point });
    const before = await instant();
    const prior = new Set(
      (await g.retrieve("Ann", { as_of: point, known_at: before })).subgraph.relations.map((r) => r.id),
    );
    expect(prior).toEqual(new Set([globex.id]));
    await g.relations.delete(globex.id);

    const held = new Set((await g.retrieve("Ann", { as_of: point })).subgraph.relations.map((r) => r.id));
    expect(held).toEqual(new Set([acme.id]));
    const versions = await g.relations.versions(acme.id);
    expect(versions[0]!.invalidated_by).toEqual(initech.id);
    expect(versions[0]!.event_time).toEqual(versions[versions.length - 1]!.created_at);
    expect(versions[0]!.created_at).toEqual(versions[0]!.invalidated_known_at);
  });

  it("a late middle fact corrects the retired history it lands in", async () => {
    const [acme, globex, initech] = [annAt("acme", 2020), annAt("globex", 2022), annAt("initech", 2024)];
    const initechId = ids.relationId("person:ann", "WORKS_AT", "company:initech");
    for (const order of [
      [acme, globex, initech],
      [acme, initech, globex],
      [initech, acme, globex],
    ]) {
      const g = await graph("supersede");
      for (const rel of order) await insert(g, [rel!]);
      const [first] = await g.relations.versions(ACME);
      const [mid] = await g.relations.versions(GLOBEX);
      expect([first!.invalidated_by, first!.invalidated_at]).toEqual([GLOBEX, at(2022)]);
      expect([mid!.invalidated_by, mid!.invalidated_at]).toEqual([initechId, at(2024)]);
      const valid = async (when: Date) =>
        new Set((await g.retrieve("Ann", { as_of: when })).subgraph.relations.map((r) => r.id));
      expect(await valid(new Date(Date.UTC(2021, 5, 1)))).toEqual(new Set([ACME]));
      expect(await valid(at(2023))).toEqual(new Set([GLOBEX]));
      expect(await valid(at(2025))).toEqual(new Set([initechId]));
    }
  });

  it("a relation ends at the earliest endpoint that displaces it in any order", async () => {
    const spec: Schema = {
      entities: [{ name: "Person" }, { name: "Company" }],
      relations: [
        { type: "WORKS_AT", from: { types: ["Person"], max_count: 1 }, to: { types: ["Company"], max_count: 1 } },
      ],
    };
    const entities = [
      { type: "Person", name: "Ann" },
      { type: "Person", name: "Bob" },
      ...["Acme", "Globex", "Initech"].map((name) => ({ type: "Company", name })),
    ];
    const link = (person: string, company: string, year: number) => ({
      from_entity: `person:${person}`,
      type: "WORKS_AT",
      to_entity: `company:${company}`,
      event_time: at(year),
    });
    const rels = [
      link("ann", "acme", 2020),
      link("ann", "globex", 2024),
      link("bob", "acme", 2022),
      link("ann", "initech", 2026),
    ];
    const annAcme = ids.relationId("person:ann", "WORKS_AT", "company:acme");
    const bobAcme = ids.relationId("person:bob", "WORKS_AT", "company:acme");
    for (const batches of [[[0], [1], [2]], [[2], [1], [0]], [[0], [3], [1, 2]], [[0, 1, 2, 3]]]) {
      const g = open({ schema: spec, contradiction: "supersede" });
      await g.insert.facts({ entities });
      for (const batch of batches) await g.insert.facts({ relations: batch.map((i) => rels[i]!) });
      const [ended] = await g.relations.versions(annAcme);
      expect([ended!.invalidated_by, ended!.invalidated_at], JSON.stringify(batches)).toEqual([bobAcme, at(2022)]);
      expect((await g.relations.get(bobAcme))?.is_current).toBe(true);
    }

    const subms = open({ schema: spec, contradiction: "supersede" });
    await subms.insert.facts({
      entities,
      relations: [
        {
          from_entity: "person:ann",
          type: "WORKS_AT",
          to_entity: "company:acme",
          event_time: "2024-01-01T00:00:00.000100Z",
        },
        {
          from_entity: "person:ann",
          type: "WORKS_AT",
          to_entity: "company:globex",
          event_time: "2024-01-01T00:00:00.000300Z",
        },
        {
          from_entity: "person:bob",
          type: "WORKS_AT",
          to_entity: "company:acme",
          event_time: "2024-01-01T00:00:00.000200Z",
        },
      ],
    });
    const [subEnded] = await subms.relations.versions(annAcme);
    expect([subEnded!.invalidated_by, jsonIso(subEnded!.invalidated_at!)]).toEqual([
      bobAcme,
      "2024-01-01T00:00:00.000200Z",
    ]);

    const lateSubms = open({ schema: spec, contradiction: "supersede" });
    await lateSubms.insert.facts({
      entities,
      relations: [
        {
          from_entity: "person:ann",
          type: "WORKS_AT",
          to_entity: "company:acme",
          event_time: "2024-01-01T00:00:00.000100Z",
        },
        {
          from_entity: "person:bob",
          type: "WORKS_AT",
          to_entity: "company:acme",
          event_time: "2024-01-01T00:00:00.000300Z",
        },
      ],
    });
    await lateSubms.insert.facts({
      relations: [
        {
          from_entity: "person:ann",
          type: "WORKS_AT",
          to_entity: "company:initech",
          event_time: "2024-01-01T00:00:00.000200Z",
        },
      ],
    });
    const annInitech = ids.relationId("person:ann", "WORKS_AT", "company:initech");
    const [corrected] = await lateSubms.relations.versions(annAcme);
    expect([corrected!.revision, corrected!.invalidated_by, jsonIso(corrected!.invalidated_at!)]).toEqual([
      2,
      annInitech,
      "2024-01-01T00:00:00.000200Z",
    ]);
  });

  it("source-withdrawn relations stay out of supersede history", async () => {
    let g = await graph("supersede");
    await g.insert.facts({ relations: [annAt("acme", 2020)] }, { source_id: "src-acme" });
    await g.insert.text("nothing happened.", { source_id: "src-acme", replace_source: true });
    const older = await g.insert.facts({ relations: [annAt("globex", 2019)] }, { source_id: "src-globex" });
    expect(older.warnings).toEqual([]);
    expect((await g.relations.list({ from_entity: "person:ann" })).items.map((r) => r.id)).toEqual([GLOBEX]);
    let [acme] = await g.relations.versions(ACME);
    expect([acme!.revision, acme!.is_current]).toEqual([1, false]);
    expect(acme!.invalidated_by?.startsWith("sv:")).toBe(true);

    g = open({ schema: SPEC, contradiction: "supersede", resolver: "default" });
    const annSmith = "person:ann-smith";
    const smithAcme = ids.relationId(annSmith, "WORKS_AT", "company:acme");
    await g.insert.facts(
      {
        entities: [...PEOPLE, { type: "Person", name: "Ann Smith", aliases: ["Annie"] }],
        relations: [{ from_entity: annSmith, type: "WORKS_AT", to_entity: "company:acme", event_time: at(2020) }],
      },
      { source_id: "src-withdrawn" },
    );
    await g.insert.text("nothing happened.", { source_id: "src-withdrawn", replace_source: true });
    await g.insert.facts(
      { relations: [{ from_entity: annSmith, type: "WORKS_AT", to_entity: "company:globex", event_time: at(2024) }] },
      { source_id: "src-globex" },
    );
    const merged = await g.insert.facts(
      {
        entities: [{ type: "Person", name: "Annie" }],
        relations: [
          { from_entity: "person:annie", type: "WORKS_AT", to_entity: "company:initech", event_time: at(2022) },
        ],
      },
      { source_id: "src-initech" },
    );
    [acme] = await g.relations.versions(smithAcme);
    expect([acme!.revision, acme!.is_current]).toEqual([1, false]);
    expect(acme!.invalidated_by?.startsWith("sv:")).toBe(true);
    await g.entities.unmerge(merged.merges[0]!.id);
    const [after] = await g.relations.versions(smithAcme);
    expect([after!.revision, after!.is_current, after!.invalidated_by]).toEqual([1, false, acme!.invalidated_by]);

    const judge: LLMClient = {
      generate: async ({ output }) => output.parse({ retired: [1] }),
    };
    const llmSpec: Schema = { ...SPEC, relations: [...(SPEC.relations ?? []), { type: "LEFT" }] };
    g = open({ schema: llmSpec, contradiction: "llm", llm: judge });
    await g.insert.facts({ entities: PEOPLE, relations: [annAt("acme", 2020)] });
    await g.relations.create("person:ann", "LEFT", "company:acme", { event_time: at(2022) });
    const late = await g.insert.facts({ relations: [annAt("globex", 2019)] });
    expect(late.warnings.map((w) => w.code)).toEqual(["contradiction_out_of_order"]);
    expect((await g.relations.list({ from_entity: "person:ann", type: "WORKS_AT" })).items).toEqual([]);
  });

  it("deleting the relation that superseded another restores it", async () => {
    const removals = [
      (g: SelfGraph) => g.relations.delete(GLOBEX),
      (g: SelfGraph) => g.entities.delete("company:globex"),
    ];
    for (const remove of removals) {
      const g = await graph("supersede");
      await insert(g, [annAt("acme", 2020)]);
      await insert(g, [annAt("globex", 2023)]);
      expect((await remove(g)).restored_relations).toBe(1);
      expect(await current(g)).toEqual([ACME]);
      const [newest, retired] = await g.relations.versions(ACME);
      expect([newest!.revision, newest!.is_current, newest!.invalidated_by]).toEqual([2, true, null]);
      expect([newest!.event_time, retired!.invalidated_by]).toEqual([at(2020), GLOBEX]);
      const tombstone = (await g.diff("1900-01-01")).relations_deleted.find((t) => t.id === GLOBEX);
      expect(tombstone!.deleted_at).toEqual(newest!.created_at);
      const valid = (await g.retrieve("Ann", { as_of: at(2024) })).subgraph.relations.map((r) => r.id);
      expect(valid).toEqual([ACME]);
      expect((await g.relations.delete(ACME)).restored_relations).toBe(0);
    }
  });

  it("deleting the newest equal-time relation restores the later write", async () => {
    const orders = [
      ["acme", "globex", "initech"],
      ["acme", "initech", "globex"],
      ["globex", "acme", "initech"],
      ["globex", "initech", "acme"],
      ["initech", "acme", "globex"],
      ["initech", "globex", "acme"],
    ];
    for (const companies of orders) {
      const g = await graph("supersede");
      const rids = companies.map((company) => ids.relationId("person:ann", "WORKS_AT", `company:${company}`));
      for (const company of companies) await insert(g, [annAt(company, 2023)]);
      expect((await g.relations.delete(rids[2]!)).restored_relations).toBe(1);
      expect(await current(g)).toEqual([rids[1]]);
      const [first] = await g.relations.versions(rids[0]!);
      expect([first!.is_current, first!.invalidated_by, first!.invalidated_at]).toEqual([false, rids[1], at(2023)]);
      const restored = (await g.relations.versions(rids[1]!))[0]!;
      expect([restored.revision, restored.is_current, restored.event_time]).toEqual([2, true, at(2023)]);
      expect((await g.relations.delete(rids[1]!)).restored_relations).toBe(1);
      expect(await current(g)).toEqual([rids[0]]);
    }
  });

  it("deleting an intermediate equal-time relation preserves the original write order", async () => {
    const permutations = (items: string[]): string[][] =>
      items.length <= 1
        ? [items]
        : items.flatMap((item, i) =>
            permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
          );
    for (const companies of permutations(["acme", "globex", "initech", "hooli"])) {
      const g = await graph("supersede");
      await g.insert.facts({ entities: [{ type: "Company", name: "Hooli" }] });
      const rids = companies.map((company) => ids.relationId("person:ann", "WORKS_AT", `company:${company}`));
      for (const company of companies) await insert(g, [annAt(company, 2023)]);
      expect((await g.relations.delete(rids[1]!)).restored_relations).toBe(0);
      expect((await g.relations.delete(rids[3]!)).restored_relations).toBe(1);
      expect(await current(g)).toEqual([rids[2]]);
    }
  });

  it("a retired relation that still does not fit is re-pointed to what displaces it", async () => {
    const initech = ids.relationId("person:ann", "WORKS_AT", "company:initech");
    const jobs = async () => {
      const g = await graph("supersede");
      for (const [company, year] of [
        ["acme", 2019],
        ["globex", 2020],
        ["initech", 2022],
      ] as const) {
        await insert(g, [annAt(company, year)]);
      }
      return g;
    };
    let g = await jobs();
    expect((await g.relations.delete(GLOBEX)).restored_relations).toBe(0);
    expect(await current(g)).toEqual([initech]);
    let [acme] = await g.relations.versions(ACME);
    expect([acme!.is_current, acme!.invalidated_by, acme!.invalidated_at]).toEqual([false, initech, at(2022)]);
    const valid = await g.retrieve("Ann", { as_of: new Date(Date.UTC(2021, 0, 1)) });
    expect(valid.subgraph.relations.map((r) => r.id)).toEqual([ACME]);

    g = await jobs();
    expect((await g.relations.delete(initech)).restored_relations).toBe(1);
    expect(await current(g)).toEqual([GLOBEX]);
    [acme] = await g.relations.versions(ACME);
    expect([acme!.is_current, acme!.invalidated_by, acme!.invalidated_at]).toEqual([false, GLOBEX, at(2020)]);
  });

  it("dedupe re-points what a folded duplicate retired to the survivor", async () => {
    const g = await graph("supersede");
    const bob = await g.relations.create("person:bob", "CEO_OF", "company:acme", { event_time: at(2020) });
    await g.relations.create("person:ann", "CEO_OF", "company:acme", { id: "relation:c2", event_time: at(2022) });
    expect((await g.relations.versions(bob.id))[0]!.invalidated_by).toBe("relation:c2");
    await g.relations.create("person:ann", "CEO_OF", "company:acme", { id: "relation:c1", contradiction: "warn" });
    await g.maintenance.dedupeRelations({ dry_run: false });
    expect((await g.relations.versions(bob.id))[0]!.invalidated_by).toBe("relation:c1");
  });

  it("a delete settles the whole endpoint again, newest first", async () => {
    const usesSpec: Schema = {
      entities: [{ name: "Person" }, { name: "Tool" }],
      relations: [{ type: "USES", from: { types: ["Person"], max_count: 2 } }],
    };
    const uses = (tool: string) => ids.relationId("person:ann", "USES", `tool:${tool}`);
    const tools = async (...names: string[]) => {
      const g = open({ schema: usesSpec, contradiction: "supersede" });
      const entities = [
        { type: "Person", name: "Ann" },
        ...["a", "b", "c", "d"].map((name) => ({ type: "Tool", name })),
      ];
      await g.insert.facts({ entities });
      for (const [i, name] of names.entries()) {
        await g.relations.create("person:ann", "USES", `tool:${name}`, { event_time: at(2020 + i) });
      }
      return g;
    };
    let g = await tools("a", "b", "c", "d");
    expect((await g.relations.delete(uses("c"))).restored_relations).toBe(1);
    expect((await current(g)).sort()).toEqual([uses("b"), uses("d")].sort());
    const [a] = await g.relations.versions(uses("a"));
    expect([a!.is_current, a!.invalidated_by, a!.invalidated_at]).toEqual([false, uses("d"), at(2023)]);

    g = await tools("a", "b", "c");
    expect((await g.relations.delete(uses("b"))).restored_relations).toBe(1);
    expect((await current(g)).sort()).toEqual([uses("a"), uses("c")].sort());
  });

  it("a delete counts retired history at the other endpoint", async () => {
    const spec: Schema = {
      entities: [{ name: "Person" }, { name: "Company" }],
      relations: [
        { type: "WORKS_AT", from: { types: ["Person"], max_count: 1 }, to: { types: ["Company"], max_count: 1 } },
      ],
    };
    const g = open({ schema: spec, contradiction: "supersede" });
    await g.insert.facts({
      entities: [
        ...["Ann", "Bob"].map((name) => ({ type: "Person", name })),
        ...["Acme", "Globex", "Initech"].map((name) => ({ type: "Company", name })),
      ],
    });
    for (const [person, company, year] of [
      ["ann", "acme", 2020],
      ["ann", "globex", 2021],
      ["bob", "acme", 2022],
      ["bob", "initech", 2023],
    ] as const) {
      await insert(g, [
        { from_entity: `person:${person}`, type: "WORKS_AT", to_entity: `company:${company}`, event_time: at(year) },
      ]);
    }
    const bobAcme = ids.relationId("person:bob", "WORKS_AT", "company:acme");
    expect((await g.relations.delete(GLOBEX)).restored_relations).toBe(0);
    const [newest, first] = await g.relations.versions(ACME);
    expect([newest!.is_current, newest!.invalidated_by, newest!.invalidated_at]).toEqual([false, bobAcme, at(2022)]);
    expect([newest!.revision, first!.invalidated_by]).toEqual([first!.revision + 1, GLOBEX]);
    const valid = await g.retrieve("Ann", { as_of: new Date(Date.UTC(2021, 5, 1)) });
    expect(valid.subgraph.relations.map((r) => r.id)).toEqual([ACME]);
  });

  for (const how of ["insert", "update"] as const) {
    const backdate = (g: SelfGraph, rid: string, rel: { event_time?: string }) =>
      how === "insert" ? insert(g, [rel]) : g.relations.update(rid, { event_time: rel.event_time });

    it(`moving the superseding fact earlier by ${how} reinstates the relation it retired`, async () => {
      const g = await graph("supersede");
      await insert(g, [annAt("acme", 2020)]);
      await insert(g, [annAt("globex", 2022)]);
      const learned = await instant();
      const moved = await backdate(g, GLOBEX, annAt("globex", 2019));
      if ("id" in moved) {
        expect([moved.id, moved.is_current, moved.invalidated_by]).toEqual([GLOBEX, false, ACME]);
        expect(moved.warnings).toEqual([]);
      }
      const [acme, old] = await g.relations.versions(ACME);
      const [globex] = await g.relations.versions(GLOBEX);
      expect([acme!.is_current, acme!.revision, acme!.event_time, acme!.invalidated_by]).toEqual([
        true,
        2,
        at(2020),
        null,
      ]);
      expect([old!.is_current, old!.invalidated_by, old!.invalidated_at]).toEqual([false, GLOBEX, at(2022)]);
      expect([globex!.is_current, globex!.invalidated_by, globex!.invalidated_at]).toEqual([false, ACME, at(2020)]);
      expect((await g.relations.list()).items.map((r) => r.id)).toEqual([ACME]);
      const valid = async (when: Date, options: object = {}) =>
        (await g.retrieve("Ann", { as_of: when, ...options })).subgraph.relations.map((r) => r.id);
      expect(await valid(new Date(Date.UTC(2019, 5, 1)))).toEqual([GLOBEX]);
      expect([await valid(at(2021)), await valid(at(2023))]).toEqual([[ACME], [ACME]]);
      expect(await valid(at(2023), { known_at: learned })).toEqual([GLOBEX]);
    });

    for (const successor of [false, true]) {
      const name = successor
        ? "stays retired when the other end displaces it"
        : "is reinstated when no end displaces it";
      it(`a relation capped at both ends ${name}, moved by ${how}`, async () => {
        const spec: Schema = {
          entities: [{ name: "Person" }, { name: "Company" }],
          relations: [
            { type: "WORKS_AT", from: { types: ["Person"], max_count: 1 }, to: { types: ["Company"], max_count: 1 } },
          ],
        };
        const link = (person: string, company: string, year: number) =>
          worksAt(`person:${person}`, `company:${company}`, year);
        const [annAcme, bobAcme, annGlobex] = [
          ["ann", "acme"],
          ["bob", "acme"],
          ["ann", "globex"],
        ].map(([person, company]) => ids.relationId(`person:${person}`, "WORKS_AT", `company:${company}`));
        const g = open({ schema: spec, contradiction: "supersede" });
        await g.insert.facts({ entities: PEOPLE });
        await insert(g, [link("ann", "acme", 2020)]);
        await insert(g, [link("ann", "globex", 2022)]);
        if (successor) await insert(g, [link("bob", "acme", 2024)]);
        await backdate(g, annGlobex!, link("ann", "globex", 2018));
        const [held] = await g.relations.versions(annAcme!);
        const [moved] = await g.relations.versions(annGlobex!);
        expect([moved!.invalidated_by, moved!.invalidated_at]).toEqual([annAcme, at(2020)]);
        expect([held!.is_current, held!.invalidated_by, held!.invalidated_at]).toEqual(
          successor ? [false, bobAcme, at(2024)] : [true, null, null],
        );
        const valid = async (when: Date) =>
          (await g.retrieve("Ann", { as_of: when })).subgraph.relations.map((r) => r.id);
        expect([await valid(at(2019)), await valid(at(2023))]).toEqual([[annGlobex], [annAcme]]);
      });
    }
  }

  it("restating a retired relation earlier by create settles the other end it sat at", async () => {
    const spec: Schema = {
      entities: [{ name: "Person" }, { name: "Company" }],
      relations: [
        { type: "WORKS_AT", from: { types: ["Person"], max_count: 1 }, to: { types: ["Company"], max_count: 1 } },
      ],
    };
    const day = (month: number, date: number): Date => new Date(Date.UTC(2020, month - 1, date));
    const settled = async (how: "insert" | "create") => {
      const g = open({ schema: spec, contradiction: "supersede" });
      await g.insert.facts({
        entities: [
          ...["Ann", "Bob", "Cy"].map((name) => ({ type: "Person", name })),
          ...["Globex", "Initech"].map((name) => ({ type: "Company", name })),
        ],
      });
      for (const [rid, person, company, when] of [
        ["y", "cy", "initech", day(8, 28)],
        ["b", "bob", "globex", day(5, 30)],
        ["z", "ann", "globex", day(9, 27)],
        ["x", "cy", "globex", day(4, 30)],
      ] as const) {
        await g.relations.create(`person:${person}`, "WORKS_AT", `company:${company}`, {
          id: `relation:${rid}`,
          event_time: when,
        });
      }
      if (how === "insert") {
        await insert(g, [
          { id: "relation:b", ...worksAt("person:bob", "company:globex"), event_time: day(3, 1).toISOString() },
        ]);
      } else {
        await g.relations.create("person:bob", "WORKS_AT", "company:globex", {
          id: "relation:b",
          event_time: day(3, 1),
        });
      }
      const [x] = await g.relations.versions("relation:x");
      const valid = await g.retrieve("Cy", { as_of: day(9, 1) });
      return [
        [x!.is_current, x!.invalidated_by, x!.invalidated_at],
        valid.subgraph.relations.map((r) => r.id),
        (await g.relations.list()).items.map((r) => r.id).sort(),
      ];
    };
    const created = await settled("create");
    expect(created).toEqual(await settled("insert"));
    expect(created).toEqual([[false, "relation:y", day(8, 28)], ["relation:y"], ["relation:y", "relation:z"]]);
  });
}

await forEachStore("contradiction and as_of", suite);
