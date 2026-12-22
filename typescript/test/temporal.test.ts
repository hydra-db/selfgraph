import { expect, it } from "vitest";
import { ConflictError, ids, type LLMClient, NotFoundError, SelfGraph, ValidationError } from "../src/index.js";
import { jsonIso } from "../src/internal/time.js";
import type { Schema } from "../src/schema.js";
import { asRead, captureWarnings, forEachStore, type StoreSpec } from "./helpers.js";
import { ACME, annAt, at, currentIds, GLOBEX, insert, instant, PEOPLE, SPEC, temporalGraphs } from "./temporal.js";

function suite(spec: StoreSpec): void {
  const { open, graph } = temporalGraphs(spec);

  it("requires visible endpoints for decision steps", async () => {
    const g = open();
    await g.insert.facts({ entities: ["Ada", "Bob", "Cy", "Dee"].map((name) => ({ type: "Person", name })) });
    const old = await g.relations.create("person:ada", "KNOWS", "person:bob", { event_time: at(2020) });
    const future = await g.relations.create("person:cy", "KNOWS", "person:dee", { event_time: at(2030) });
    const decision = await g.decisions.create("Choose supplier", {
      steps: [old.id, future.id],
      event_time: at(2020),
    });
    const result = await g.retrieve("Ada", { k: 1, as_of: at(2025) });
    expect(result.subgraph.entities.map((e) => e.id).sort()).toEqual(["person:ada", "person:bob"]);
    expect(result.subgraph.relations.map((r) => r.id)).toEqual([old.id]);
    expect(result.subgraph.decisions).toEqual([]);
    expect((await g.retrieve("Ada", { k: 1 })).subgraph.decisions.map((d) => d.id)).toEqual([decision.id]);
    await g.relations.update(future.id, { event_time: at(2022) });
    expect((await g.retrieve("Ada", { k: 1, as_of: at(2025) })).subgraph.decisions.map((d) => d.id)).toEqual([
      decision.id,
    ]);
  });

  it("makes entities named by a backdated decision visible at its event time", async () => {
    const g = open();
    const learned = await instant();
    const eventTime = at(2026);
    await g.insert.facts({
      entities: ["Ana", "Postgres", "MySQL"].map((name, i) => ({
        type: i === 0 ? "Person" : "Tool",
        name,
      })),
      decisions: [
        {
          title: "Use Postgres for billing",
          actor_entity: "person:ana",
          outcome_entity: "tool:postgres",
          alternative_entities: ["tool:mysql"],
          event_time: eventTime,
        },
      ],
    });

    const historical = await g.retrieve("Ana Postgres", { as_of: new Date(Date.UTC(2026, 10, 15)) });
    expect(historical.subgraph.entities.map((e) => e.id).sort()).toEqual(["person:ana", "tool:mysql", "tool:postgres"]);
    expect(await g.entities.get("tool:mysql", { as_of: new Date(Date.UTC(2026, 10, 15)) })).not.toBeNull();
    expect(
      await g.entities.get("tool:mysql", { as_of: new Date(Date.UTC(2026, 10, 15)), known_at: learned }),
    ).toBeNull();
    expect(historical.subgraph.decisions.map((d) => d.title)).toEqual(["Use Postgres for billing"]);
    expect(historical.context).toContain("GRAPH [unsourced] | Decision: Use Postgres for billing");
    expect(
      (await g.retrieve("Ana Postgres", { as_of: new Date(Date.UTC(2026, 10, 15)), known_at: learned })).subgraph
        .decisions,
    ).toEqual([]);
  });

  it("does not make future step endpoints visible through a backdated decision", async () => {
    const g = open();
    await g.insert.facts({ entities: ["Ada", "Cy", "Dee"].map((name) => ({ type: "Person", name })) });
    const future = await g.relations.create("person:cy", "KNOWS", "person:dee", { event_time: at(2030) });
    await g.decisions.create("Choose supplier", {
      actor_entity: "person:ada",
      steps: [future.id],
      event_time: at(2020),
    });

    const result = await g.retrieve("Ada", { as_of: at(2025) });
    expect(result.subgraph.entities.map((entity) => entity.id)).toEqual(["person:ada"]);
    expect(await g.entities.get("person:cy", { as_of: at(2025) })).toBeNull();
    expect(await g.entities.get("person:dee", { as_of: at(2025) })).toBeNull();
    expect(result.subgraph.decisions).toEqual([]);
  });

  it("does not expose an entity added to a backdated decision after known_at", async () => {
    const g = open();
    await g.insert.facts({ entities: [{ type: "Person", name: "Ada" }] });
    const decision = await g.decisions.create("Choose supplier", {
      actor_entity: "person:ada",
      event_time: at(2020),
    });
    const learned = await instant();
    await g.insert.facts({ entities: [{ type: "Company", name: "Acme" }] });
    await g.decisions.update(decision.id, { outcome_entity: "company:acme" });

    const historical = await g.retrieve("Ada Acme", { as_of: at(2025), known_at: learned });
    expect(historical.subgraph.entities.map((entity) => entity.id)).not.toContain("company:acme");
    expect(historical.subgraph.decisions).toEqual([]);
    expect(await g.entities.get("company:acme", { as_of: at(2025), known_at: learned })).toBeNull();
    expect(await g.entities.get("company:acme", { as_of: at(2025), known_at: await instant() })).not.toBeNull();
  });

  for (const side of ["from", "to"] as const) {
    for (const defaultTime of [false, true]) {
      it(`strict retired historical replay at ${side}, default time ${defaultTime}`, async () => {
        const schema: Schema = {
          entities: [{ name: "Person" }, { name: "Company" }],
          relations: [{ type: "WORKS_AT", [side]: { max_count: 1 } }],
        };
        const g = open({ schema, schema_mode: "strict" });
        const fact = (company: string, year: number) => {
          const rel = annAt(company, year);
          return side === "from" ? rel : { ...rel, from_entity: rel.to_entity, to_entity: rel.from_entity };
        };
        const old = fact("acme", 2020);
        await g.insert.facts({ entities: PEOPLE, relations: [old] });
        await g.insert.facts({ relations: [fact("globex", 2023)] }, { contradiction: "supersede" });
        const rid = ids.relationId(old.from_entity, old.type, old.to_entity);
        const before = await g.relations.versions(rid);
        const { event_time: _time, ...undated } = old;
        const replay = defaultTime ? undated : old;
        const result = await g.insert.facts(
          { relations: [replay, replay] },
          defaultTime ? { event_time: "2020-01-01" } : {},
        );
        expect(result.warnings).toEqual([]);
        expect(asRead(result.relations)).toEqual(before);
        expect(await g.relations.versions(rid)).toEqual(before);
        expect(await g.relations.get(rid)).toBeNull();
        expect((await g.relations.list()).items).toHaveLength(1);
        for (const year of [2023, 2024]) {
          for (const batch of [[fact("acme", year)], [old, fact("acme", year)], [fact("acme", year), old]]) {
            await expect(g.insert.facts({ relations: batch })).rejects.toThrow(/would exceed max_count/);
            expect(await g.relations.versions(rid)).toEqual(before);
          }
        }
      });
    }
  }

  it.each([
    "0001-01-01T00:00:00+01:00",
    "9999-12-31T23:00:00-02:00",
    new Date("0000-01-01T00:00:00Z"),
    new Date("+010000-01-01T00:00:00Z"),
  ])("rejects %s before a relation is stored", async (value) => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.create("Acme", "Company");
    await expect(
      g.relations.create("person:ann", "WORKS_AT", "company:acme", {
        id: "relation:invalid",
        event_time: value,
      }),
    ).rejects.toThrow(new ValidationError("event_time is outside the representable datetime range"));
    expect((await g.relations.list()).items).toEqual([]);
  });

  it("warn keeps both and replaces the in-batch cardinality warning, off skips it, schema_mode off keeps it", async () => {
    const g = await graph();
    await insert(g, [annAt("acme", 2020)]);
    const result = await insert(g, [annAt("globex", 2023)]);
    expect(result.warnings.map((w) => [w.code, w.message])).toEqual([
      [
        "contradiction",
        `relation ${GLOBEX} contradicts current WORKS_AT relation(s) ${ACME} at from entity person:ann (max_count 1)`,
      ],
    ]);
    expect((await g.relations.list()).items).toHaveLength(2);
    const fresh = open({ schema: SPEC });
    const both = await fresh.insert.facts({ entities: PEOPLE, relations: [annAt("acme"), annAt("globex")] });
    expect(both.warnings.map((w) => w.code)).toEqual(["contradiction"]);
    expect((await fresh.relations.list()).items).toHaveLength(2);
    const quiet = await graph("off");
    await insert(quiet, [annAt("acme", 2020)]);
    expect((await insert(quiet, [annAt("globex", 2023)])).warnings).toEqual([]);
    expect((await insert(quiet, [annAt("acme"), annAt("globex", 2024)])).warnings).toEqual([]);
    const off = await graph("warn", "off");
    expect((await insert(off, [annAt("acme"), annAt("globex")])).warnings.map((w) => w.code)).toEqual([
      "contradiction",
    ]);
  });

  it("supersede retires the older relation in place through aliases and the to side, and lists it on request", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2020)]);
    const employed = { ...annAt("globex", 2023), type: "employed by" };
    expect((await insert(g, [employed])).warnings.map((w) => [w.code, w.message])).toEqual([
      [
        "relation_superseded",
        `relation ${ACME} was superseded by ${GLOBEX}, a newer WORKS_AT relation at from entity person:ann (max_count 1)`,
      ],
    ]);
    expect(await g.relations.get(ACME)).toBeNull();
    const [old] = await g.relations.versions(ACME);
    expect([old?.revision, old?.is_current, old?.invalidated_at, old?.invalidated_by]).toEqual([
      1,
      false,
      at(2023),
      GLOBEX,
    ]);
    expect((await g.relations.list()).items.map((r) => r.id)).toEqual([GLOBEX]);
    const listed = (await g.relations.list({ include_invalidated: true })).items;
    expect(listed.map((r) => [r.id, r.is_current]).sort()).toEqual(
      [
        [ACME, false],
        [GLOBEX, true],
      ].sort(),
    );
    await insert(g, [{ from_entity: "person:ann", type: "CEO_OF", to_entity: "company:acme" }]);
    await insert(g, [{ from_entity: "person:bob", type: "CEO_OF", to_entity: "company:acme" }]);
    expect(await g.relations.get(ids.relationId("person:ann", "CEO_OF", "company:acme"))).toBeNull();
  });

  it("supersede resolves a batch in input order and writes an older fact as already invalidated", async () => {
    const g = await graph("supersede");
    const result = await insert(g, [annAt("acme", 2020), annAt("globex", 2023)]);
    expect(result.relations.map((r) => [r.id, r.is_current, r.invalidated_by])).toEqual([
      [ACME, false, GLOBEX],
      [GLOBEX, true, null],
    ]);
    expect(result.warnings.map((w) => w.code)).toEqual(["relation_superseded"]);
    const h = await graph("supersede");
    await insert(h, [annAt("globex", 2023)]);
    const late = await insert(h, [annAt("acme", 2020)]);
    expect(late.warnings.map((w) => [w.code, w.message])).toEqual([
      [
        "contradiction_out_of_order",
        `relation ${ACME} is older than current WORKS_AT relation ${GLOBEX} at from entity person:ann, so ${GLOBEX} stays current`,
      ],
    ]);
    expect(late.relations.map((r) => [r.is_current, r.invalidated_at, r.invalidated_by])).toEqual([
      [false, at(2023), GLOBEX],
    ]);
    expect((await h.relations.list()).items.map((r) => r.id)).toEqual([GLOBEX]);
    expect((await h.relations.list({ include_invalidated: true })).items.map((r) => r.id)).toEqual(
      [ACME, GLOBEX].sort(),
    );
    expect((await insert(h, [annAt("acme", 2020)])).relations.map((r) => [r.id, r.is_current])).toEqual([
      [ACME, false],
    ]);
    const valid = async (year: number) =>
      new Set((await h.retrieve("Ann", { as_of: at(year) })).subgraph.relations.map((r) => r.id));
    expect([await valid(2019), await valid(2021), await valid(2024)]).toEqual([
      new Set(),
      new Set([ACME]),
      new Set([GLOBEX]),
    ]);
    const older = await h.relations.create("person:ann", "WORKS_AT", "company:initech", { event_time: at(2022) });
    expect([older.is_current, older.invalidated_by]).toEqual([false, GLOBEX]);
  });

  it("decision steps may name a retired relation and versions of an unknown id throw", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2020), annAt("globex", 2023)]);
    const decision = { title: "Joined Acme", actor_entity: "person:ann", steps: [ACME] };
    const [dec] = (await g.insert.facts({ decisions: [decision] } as never, { contradiction: "off" })).decisions;
    expect(dec?.steps.map((s) => [s.relation_id, s.to_entity])).toEqual([[ACME, "company:acme"]]);
    const created = await g.decisions.create("Left Acme", { steps: [ACME, GLOBEX], actor_entity: "person:ann" });
    expect(created.steps.map((s) => s.relation_id)).toEqual([ACME, GLOBEX]);
    const ghost = "decision step references unknown relation 'relation:ghost'";
    await expect(g.insert.facts({ decisions: [{ ...decision, steps: ["relation:ghost"] }] } as never)).rejects.toThrow(
      ghost,
    );
    await expect(
      g.decisions.create("Joined Acme", { steps: ["relation:ghost"], actor_entity: "person:ann" }),
    ).rejects.toThrow(ghost);
    await expect(g.relations.versions("relation:ghost")).rejects.toThrow(NotFoundError);
    await expect(g.preferences.versions("preference:ghost")).rejects.toThrow("'preference:ghost' does not exist");
  });

  it("reasserts as the next revision, restates history idempotently, and conflicts on a current create", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2020)]);
    await insert(g, [annAt("globex", 2023)]);
    for (let i = 0; i < 2; i++) {
      const [same] = (await insert(g, [annAt("acme", 2020)])).relations;
      expect([same?.revision, same?.is_current]).toEqual([1, false]);
    }
    const [back] = (await insert(g, [annAt("acme", 2024, { role: "cto" })])).relations;
    expect([back?.revision, back?.is_current, back?.invalidated_at]).toEqual([2, true, null]);
    expect((await g.relations.versions(ACME)).map((v) => v.revision)).toEqual([2, 1]);
    expect((await g.relations.versions(GLOBEX))[0]?.invalidated_by).toBe(ACME);
    await expect(g.relations.create("person:ann", "WORKS_AT", "company:acme")).rejects.toThrow(ConflictError);
    const again = await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2025) });
    expect([again.revision, again.is_current]).toEqual([2, true]);
    expect((await g.relations.versions(ACME))[0]?.invalidated_at).toEqual(at(2025));
    const { result, warnings } = await captureWarnings(() =>
      g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: "2026-01-01" }),
    );
    expect([result.revision, result.properties, result.event_time]).toEqual([3, {}, at(2026)]);
    expect(warnings).toContain(
      `selfgraph: schema warning [relation_reasserted]: relation ${ACME} was invalidated by ${GLOBEX} at 2025-01-01T00:00:00Z (revision 2); reasserted as revision 3 with exactly the given properties`,
    );
  });

  it("create warns on stderr and update of an invalidated relation explains how to reassert", async () => {
    const g = await graph();
    await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2020) });
    const { warnings } = await captureWarnings(() =>
      g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2023) }),
    );
    expect(warnings).toEqual([
      `selfgraph: schema warning [contradiction]: relation ${GLOBEX} contradicts current WORKS_AT relation(s) ${ACME} at from entity person:ann (max_count 1)`,
    ]);
    await g.relations.delete(GLOBEX);
    await g.relations.create("person:ann", "WORKS_AT", "company:globex", {
      event_time: at(2023),
      contradiction: "supersede",
    });
    await expect(g.relations.update(ACME, { set_properties: { x: 1 } })).rejects.toThrow(
      `relation ${ACME} was invalidated by ${GLOBEX} at 2023-01-01T00:00:00Z; create it again to reassert it`,
    );
    expect((await g.relations.delete(ACME)).deleted_relation_versions).toBe(1);
  });

  it("strict schema rejects an over-max batch, and a stored conflict unless superseding or off, and validates modes", async () => {
    const batch = await graph("supersede", "strict");
    await expect(insert(batch, [annAt("acme"), annAt("globex")])).rejects.toThrow(/above max 1/);
    expect((await batch.relations.list()).items).toEqual([]);
    await expect(insert(batch, [annAt("acme")], "yes" as never)).rejects.toThrow(/contradiction must be one of/);
    expect(() => new SelfGraph(spec.make(), { contradiction: "newest" as never })).toThrow(
      "contradiction must be one of off, warn, supersede, llm, got 'newest'",
    );
    const strict = await graph("warn", "strict");
    await strict.relations.create("person:ann", "WORKS_AT", "company:acme");
    await expect(strict.relations.create("person:ann", "WORKS_AT", "company:globex")).rejects.toThrow(
      "would exceed max_count 1 for WORKS_AT at from entity person:ann",
    );
    await expect(insert(strict, [annAt("globex")])).rejects.toThrow(`relation ${GLOBEX} would exceed max_count 1`);
    expect((await strict.relations.list()).items.map((r) => r.id)).toEqual([ACME]);
    const off = await graph("off", "strict");
    await off.relations.create("person:ann", "WORKS_AT", "company:acme");
    await off.relations.create("person:ann", "WORKS_AT", "company:globex");
    expect((await insert(off, [annAt("acme"), annAt("initech")])).warnings).toEqual([]);
    expect((await off.relations.list()).items).toHaveLength(3);
    const g = await graph("supersede", "strict");
    await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    expect((await g.relations.create("person:ann", "WORKS_AT", "company:globex")).is_current).toBe(true);
    await insert(g, [annAt("initech")]);
    expect((await g.relations.list()).items.map((r) => r.to_entity)).toEqual(["company:initech"]);
  });

  it("flags a within-batch conflict through aliases, letter case, and extraction", async () => {
    const schema: Schema = { ...SPEC, entities: [{ name: "Person", aliases: ["Human"] }, { name: "Company" }] };
    const variants: Array<[[string, string], [string, string]]> = [
      [
        ["Person", "WORKS_AT"],
        ["Person", "employed by"],
      ],
      [
        ["Human", "WORKS_AT"],
        ["Person", "WORKS_AT"],
      ],
      [
        ["person", "works at"],
        ["PERSON", "WORKS_AT"],
      ],
    ];
    const companies = [
      { type: "Company", name: "Acme" },
      { type: "Company", name: "Globex" },
    ];
    for (const [[t1, r1], [t2, r2]] of variants) {
      const g = open({ schema });
      const result = await g.insert.facts({
        entities: [{ type: t1, name: "Ann" }, { type: t2, name: "Ann" }, ...companies],
        relations: [
          { from_entity: ids.entityId(t1, "Ann"), type: r1, to_entity: "company:acme" },
          { from_entity: ids.entityId(t2, "Ann"), type: r2, to_entity: "company:globex" },
        ],
      });
      expect(
        result.warnings.map((w) => w.code),
        `${t1} / ${t2}`,
      ).toEqual(["contradiction"]);
    }
    const extracted = {
      entities: [
        { type: "person", name: "Ann", aliases: null },
        { type: "company", name: "Acme", aliases: null },
        { type: "company", name: "Globex", aliases: null },
      ],
      relations: [
        { from_name: "Ann", type: "works at", to_name: "Acme", event_time: null },
        { from_name: "Ann", type: "WORKS_AT", to_name: "Globex", event_time: null },
      ],
      preferences: [],
      decisions: [],
    };
    const llm: LLMClient = { generate: async ({ output }) => output.parse(extracted) };
    const result = await open({ schema, llm }).insert.text("Ann works at Acme and at Globex.");
    expect(result.warnings.map((w) => w.code)).toEqual(["contradiction"]);
  });

  it("keeps surface variants that share an id as one relation and a same-named child type apart", async () => {
    const g = open({ schema: SPEC });
    const variants = [
      { type: "Person", name: "Ann" },
      { type: "Company", name: "Acme Corp" },
      { type: "Company", name: "Acme Inc" },
    ];
    const result = await g.insert.facts({ entities: variants, relations: [annAt("acme"), annAt("acme")] });
    expect(result.warnings.map((w) => w.code)).toEqual(["rows_folded"]);
    expect(new Set(result.relations.map((r) => r.id))).toEqual(new Set([ACME]));
    const schema: Schema = { ...SPEC, entities: [...SPEC.entities!, { name: "Manager", parent: "Person" }] };
    const rels = [annAt("acme"), { ...annAt("globex"), from_entity: "manager:ann" }];
    const exact = await open({ schema }).insert.facts({
      entities: [...PEOPLE, { type: "Manager", name: "Ann" }],
      relations: rels,
    });
    expect(exact.warnings).toEqual([]);
    const h = open({ schema, resolver: "default" });
    await h.insert.facts({ entities: PEOPLE, relations: [annAt("acme")] });
    const merged = await h.insert.facts({ entities: [{ type: "Manager", name: "Ann" }], relations: rels.slice(1) });
    expect(merged.warnings.map((w) => w.code)).toEqual(["entity_merged", "contradiction"]);
  });

  it("undated restatement keeps event_time and supersede order", async () => {
    const g = await graph("supersede");
    await g.insert.facts({ relations: [annAt("acme", 2020)] }, { source_id: "a" });
    await g.insert.facts({ relations: [annAt("acme")] }, { source_id: "b" });
    const current = (await g.relations.get(ACME))!;
    expect([current.event_time, current.revision, current.source_count]).toEqual([at(2020), 1, 2]);
    const res = await g.insert.facts({ relations: [annAt("globex", 2022)] }, { source_id: "c" });
    expect(res.warnings.map((w) => w.code)).toEqual(["relation_superseded"]);
    expect((await g.relations.list()).items.map((r) => r.id)).toEqual([GLOBEX]);
    const asOf = new Set((await g.retrieve("Ann", { as_of: at(2023) })).subgraph.relations.map((r) => r.id));
    expect(asOf).toEqual(new Set([GLOBEX]));
  });

  it("does not treat equal effective times as out of order, and a create without event_time supersedes from now", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2024)]);
    const result = await insert(g, [annAt("globex", 2024)]);
    expect(result.warnings.map((w) => w.code)).toEqual(["relation_superseded"]);
    expect(result.relations[0]!.is_current).toBe(true);
    const h = await graph("supersede");
    await h.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2024) });
    expect(
      (await h.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2024) })).is_current,
    ).toBe(true);
    const k = await graph("supersede");
    const first = await k.relations.create("person:ann", "WORKS_AT", "company:acme");
    const later = await k.relations.create("person:ann", "WORKS_AT", "company:globex", {
      event_time: first.created_at,
    });
    expect(later.is_current).toBe(true);
    expect(await k.relations.get(ACME)).toBeNull();
    const now = await graph("supersede");
    await insert(now, [annAt("acme", 2020)]);
    const rel = await now.relations.create("person:ann", "WORKS_AT", "company:globex");
    expect([rel.event_time, rel.is_current]).toEqual([null, true]);
    expect((await now.relations.versions(ACME))[0]?.invalidated_at).toEqual(rel.created_at);
  });

  it("breaks equal effective times by input order, then by write order", async () => {
    for (const year of [undefined, 2024]) {
      for (const companies of [
        ["acme", "globex"],
        ["globex", "acme"],
      ]) {
        const [first, last] = companies.map((c) => ids.relationId("person:ann", "WORKS_AT", `company:${c}`));
        const g = await graph("supersede");
        const result = await insert(
          g,
          companies.map((c) => annAt(c!, year)),
        );
        expect(result.relations.map((r) => [r.id, r.is_current])).toEqual([
          [first, false],
          [last, true],
        ]);
        await insert(g, [annAt("initech", 2000)]);
        await insert(
          g,
          companies.map((c) => annAt(c!, year)),
        );
        expect(await currentIds(g)).toEqual([last]);
        const h = await graph("supersede");
        await insert(h, [annAt(companies[0]!, 2024)]);
        expect((await insert(h, [annAt(companies[1]!, 2024)])).relations[0]!.is_current).toBe(true);
        await insert(h, [annAt(companies[0]!, 2024), annAt(companies[1]!, 2024)]);
        expect(await currentIds(h)).toEqual([last]);
        const d = await graph("supersede");
        await insert(d, [annAt(companies[0]!, 2024), annAt(companies[1]!, 2024), annAt(companies[0]!, 2024)]);
        expect(await currentIds(d)).toEqual([first]);
        const k = await graph("supersede");
        await insert(k, [annAt(companies[0]!, 2024)]);
        const res = await insert(k, [annAt(companies[1]!, 2024), annAt(companies[0]!, 2024)]);
        expect(res.warnings.map((w) => [w.code, w.message])).toEqual([
          [
            "contradiction_out_of_order",
            `relation ${first} has the same effective time as, and was written before, current WORKS_AT relation ` +
              `${last} at from entity person:ann, so ${last} stays current`,
          ],
        ]);
      }
    }
  });

  it("keeps retired equal-time history across a no-op write", async () => {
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
      for (const c of companies) await insert(g, [annAt(c, 2024)]);
      const rids = companies.map((c) => ids.relationId("person:ann", "WORKS_AT", `company:${c}`));
      const history = () => Promise.all(rids.map((rid) => g.relations.versions(rid)));
      expect(await currentIds(g)).toEqual([rids[2]]);
      const before = await history();
      await insert(g, [annAt(companies[2]!, 2024)]);
      expect(await history()).toEqual(before);
      await g.insert.facts({ entities: [{ type: "Company", name: "Hooli" }], relations: [annAt("hooli", 2000)] });
      expect(await history()).toEqual(before);
    }
  });

  it("retrieve as_of reads revisions, invalidation, and entity existence", async () => {
    const g = await graph("supersede");
    const unchanged = await g.retrieve("Ann");
    expect(await g.retrieve("Ann", { as_of: null })).toEqual(unchanged);
    const rel = await g.relations.create("person:ann", "WORKS_AT", "company:acme", { properties: { role: "dev" } });
    const first = await instant();
    await g.relations.update(rel.id, { set_properties: { role: "cto" } });
    expect((await g.retrieve("Ann", { as_of: first })).context).toContain(
      "GRAPH [unsourced] | Ann -[WORKS_AT]-> Acme {role=dev}",
    );
    expect((await g.retrieve("Ann", { as_of: await instant() })).context).toContain("{role=cto}");
    await g.relations.create("person:ann", "WORKS_AT", "company:globex");
    const between = await instant();
    await g.insert.facts({ entities: [{ type: "Person", name: "Zed" }] });
    const ids = async (asOf: Date | string) =>
      (await g.retrieve("Ann Zed", { as_of: asOf })).subgraph.relations.map((r) => r.id);
    expect(await ids(first)).toEqual([ACME]);
    expect(await ids(between)).toEqual([GLOBEX]);
    expect((await g.retrieve("Zed", { as_of: between })).seeds).toEqual([]);
    expect((await g.retrieve("Zed", { as_of: between.toISOString() })).seeds).toEqual([]);
  });

  it("retrieve as_of reads backdated facts and passages on the valid-time axis, picking the highest revision in effect", async () => {
    const g = open();
    const base = { from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme" };
    await g.insert.facts({
      entities: PEOPLE,
      relations: [{ ...base, properties: { role: "dev" }, event_time: "2020-01-01T00:00:00Z" }],
    });
    await g.relations.update(ACME, { set_properties: { role: "cto" }, event_time: "2022-01-01T00:00:00Z" });
    const asOf = async (year: number) => g.retrieve("Ann Acme", { as_of: new Date(Date.UTC(year, 5, 1)) });
    expect((await asOf(2021)).context.split("\n")).toContain("GRAPH [unsourced] | Ann -[WORKS_AT]-> Acme {role=dev}");
    expect((await asOf(2021)).subgraph.entities.map((e) => e.id).sort()).toEqual(["company:acme", "person:ann"]);
    expect((await asOf(2023)).context.split("\n")).toContain("GRAPH [unsourced] | Ann -[WORKS_AT]-> Acme {role=cto}");
    const early = await asOf(2019);
    expect([early.seeds, early.subgraph.entities, early.subgraph.relations, early.context]).toEqual([[], [], [], ""]);

    const h = open();
    const t2020 = "2020-01-01T00:00:00Z";
    await h.entities.create("Jane Q Doe", "Person");
    await h.entities.create("Acme", "Company");
    const rel = await h.relations.create("person:jane-q-doe", "WORKS_AT", "company:acme", { event_time: t2020 });
    await h.entities.create("Python", "Tool");
    await h.entities.create("Rust", "Tool");
    await h.preferences.create("person:jane-q-doe", "tool", "tool:python", { event_time: t2020 });
    await h.decisions.create("Pick Rust", { steps: [rel.id], outcome_entity: "tool:rust", event_time: t2020 });
    const past = await h.retrieve("Jane", { as_of: "2021-01-01T00:00:00Z" });
    expect(past.context.split("\n")).toContain("GRAPH [unsourced] | Jane Q Doe prefers Python (tool)");
    expect(past.context).not.toContain("tool:python");
    expect(past.subgraph.decisions.map((d) => d.title)).toEqual(["Pick Rust"]);
    expect((await h.retrieve("Jane")).subgraph.decisions.map((d) => d.title)).toEqual(["Pick Rust"]);

    const k = open();
    await k.insert.facts({ entities: PEOPLE });
    const titled = await k.relations.create("person:ann", "WORKS_AT", "company:acme");
    await k.relations.update(titled.id, { set_properties: { title: "Dev" }, event_time: at(2025) });
    for (const when of [await instant(), at(2099), new Date(Date.UTC(2025, 5, 1))]) {
      expect((await k.retrieve("Ann Acme", { as_of: when })).context.split("\n")).toContain(
        "GRAPH [unsourced] | Ann -[WORKS_AT]-> Acme {title=Dev}",
      );
    }
    expect((await k.retrieve("Ann", { as_of: at(2024) })).subgraph.relations).toEqual([]);

    const p = open();
    await p.insert.facts({ entities: PEOPLE });
    await p.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2020) });
    await p.insert.text("Ann works at Acme.", { source_id: "note", event_time: at(2020) });
    expect((await p.retrieve("Ann Acme", { as_of: at(2021) })).context.split("\n")).toContain(
      "SOURCE | Ann works at Acme.",
    );
    expect((await p.retrieve("Ann Acme", { as_of: at(2019) })).context).not.toContain("Ann works at Acme.");
  });

  it("known_at reads what the graph held before a backdated correction", async () => {
    const g = await graph("supersede");
    const acme = await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2024) });
    const learned = await instant();
    const globex = await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2025) });
    const held = async (options: object) => (await g.retrieve("Ann", options)).subgraph.relations;
    const mid2025 = new Date(Date.UTC(2025, 5, 1));
    expect((await held({ as_of: mid2025 })).map((r) => r.id)).toEqual([globex.id]);
    const [then] = await held({ as_of: mid2025, known_at: learned });
    expect([then!.id, then!.is_current, then!.invalidated_at, then!.invalidated_known_at]).toEqual([
      acme.id,
      true,
      null,
      null,
    ]);
    expect((await held({ known_at: learned })).map((r) => r.id)).toEqual([acme.id]);
    expect((await held({ known_at: await instant() })).map((r) => r.id)).toEqual([globex.id]);
    const [old] = await held({ as_of: new Date(Date.UTC(2024, 5, 1)) });
    expect([old!.id, old!.is_current, old!.invalidated_by]).toEqual([acme.id, false, globex.id]);
    expect(old!.invalidated_known_at!.getTime()).toBeGreaterThan(learned.getTime());
    const report = await g.checkAnswerable("Ann Globex", { as_of: mid2025, known_at: learned });
    expect([report.verdict, report.missing]).toEqual(["partial", ["globex"]]);
    await expect(g.retrieve("Ann", { known_at: "soon" })).rejects.toThrow(/invalid known_at/);
  });

  it("known_at reads a returned timestamp the same as its ISO text or a Date copy", async () => {
    const g = await graph();
    const rel = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    const stamp = rel.created_at;
    for (const known_at of [stamp, stamp.toISOString(), new Date(stamp.getTime()), jsonIso(stamp)]) {
      expect((await g.neighbors("person:ann", { known_at })).relations.map((r) => r.id)).toEqual([rel.id]);
    }
  });

  it("known_at leaves out entities, decisions, certifications, revisions, and passages written later", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE });
    const rel = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    await g.insert.text("Ann works at Acme in Berlin.", { source_id: "note" });
    const learned = await instant();
    await g.relations.certify(rel.id, { by: "ops" });
    await g.entities.create("Zed", "Person");
    await g.decisions.create("Join Acme", { steps: [rel.id], actor_entity: "person:ann", event_time: at(2020) });
    await g.relations.update(rel.id, { set_properties: { role: "cto" }, event_time: at(2020) });
    await g.insert.text("Ann works at Acme in Paris.", { source_id: "note", replace_source: true });
    const then = await g.retrieve("Ann Acme Zed Berlin Paris", { as_of: at(2099), known_at: learned });
    expect(then.subgraph.entities.map((e) => e.id)).not.toContain("person:zed");
    expect(then.subgraph.decisions).toEqual([]);
    const [held] = then.subgraph.relations.filter((r) => r.id === rel.id);
    expect([held!.revision, held!.is_current, held!.certified_at]).toEqual([1, true, null]);
    expect(then.context).not.toContain("[certified]");
    expect(then.context.split("\n")).toContain("SOURCE | Ann works at Acme in Berlin.");
    expect(then.context).not.toContain("Ann works at Acme in Paris.");
    const later = await g.retrieve("Ann Acme Zed Berlin Paris", { as_of: at(2099) });
    expect(later.subgraph.entities.map((e) => e.id)).toContain("person:zed");
    expect(later.subgraph.decisions.map((d) => d.title)).toEqual(["Join Acme"]);
    expect(later.context.split("\n")).toContain("SOURCE | Ann works at Acme in Paris.");
    expect(later.context).not.toContain("Ann works at Acme in Berlin.");
    expect((await g.checkAnswerable("Zed", { known_at: learned })).verdict).toBe("not_answerable");
    expect((await g.checkAnswerable("Zed", { known_at: await instant() })).verdict).toBe("answerable");
  });

  it("known_at keeps passages through reinserts and replacement history", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE });
    const berlin = "Ann works at Acme in Berlin.";
    const paris = "Ann works at Acme in Paris.";
    await g.insert.text(berlin, { source_id: "note" });
    const first = await instant();
    await g.insert.text(berlin, { source_id: "note" });
    await g.insert.text(paris, { source_id: "note", replace_source: true });
    const replaced = await instant();
    await g.insert.text(berlin, { source_id: "note", replace_source: true });
    const quoted = async (known: Date) => {
      const lines = (await g.retrieve("Ann Acme Berlin Paris", { as_of: at(2099), known_at: known })).context.split(
        "\n",
      );
      return [berlin, paris].filter((line) => lines.includes(`SOURCE | ${line}`));
    };
    expect(await quoted(first)).toEqual([berlin]);
    expect(await quoted(replaced)).toEqual([paris]);
    expect(await quoted(await instant())).toEqual([berlin]);
  });
}

await forEachStore("contradiction and as_of", suite);
