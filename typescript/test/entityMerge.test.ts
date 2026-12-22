import { expect, it } from "vitest";

import {
  ConflictError,
  type LLMClient,
  NotFoundError,
  preferenceId,
  relationId,
  type SelfGraph,
  ValidationError,
} from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const [ACME, ACME_W, ADA, GLOBEX] = ["company:acme", "company:acme-widgets", "person:ada", "company:globex"];
const WORKS = { from_entity: ADA, type: "WORKS_AT", to_entity: ACME_W, evidence: [{ source_id: "s1", quote: "q" }] };
const ENTITIES = [
  { type: "Company", name: "Acme", properties: { hq: "SF" } },
  {
    type: "Company",
    name: "Acme Widgets",
    aliases: ["AW"],
    external_ids: { ticker: "AC" },
    properties: { hq: "NY", size: 5 },
  },
  { type: "Person", name: "Ada" },
  { type: "Company", name: "Globex" },
];
const RELATIONS = [
  WORKS,
  { from_entity: ACME_W, type: "PARTNER_OF", to_entity: GLOBEX, properties: { since: 2020 } },
  { from_entity: ACME_W, type: "OWNS", to_entity: ACME },
];

const sorted = <T>(items: T[]): T[] => items.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));

/**
 * Read entities, relations, preferences, and decisions with their evidence, without timestamps.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<unknown>): the snapshot.
 */
async function state(g: SelfGraph): Promise<unknown> {
  const entities: Record<string, unknown> = {};
  for (const e of (await g.entities.list({ limit: 1000 })).items) {
    const evidence = sorted((await g.entities.evidence(e.id)).items.map((v) => [v.source_id, v.quote]));
    entities[e.id] = [e.name, [...e.aliases].sort(), e.external_ids, e.properties, e.source_count, evidence];
  }
  const relations: Record<string, unknown> = {};
  for (const r of (await g.relations.list({ include_invalidated: true, limit: 1000 })).items) {
    const evidence = sorted((await g.relations.evidence(r.id)).items.map((v) => [v.source_id, v.quote]));
    relations[r.id] = [r.revision, r.is_current, r.properties, r.source_count, evidence];
  }
  const prefs = (await g.preferences.list({ limit: 1000 })).items.map((p) => [p.id, p.about_entity, p.strength]);
  const decisions = (await g.decisions.list({ limit: 1000 })).items.map((d) => [
    d.id,
    d.actor_entity,
    d.outcome_entity,
    d.alternative_entities,
    d.steps.map((s) => s.relation_id),
  ]);
  return [entities, relations, prefs, decisions];
}

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "merge");
  const graph = async (): Promise<SelfGraph> => {
    const g = open({ resolver: "exact" });
    const [works] = (await g.insert.facts({ entities: ENTITIES, relations: [WORKS] }, { source_id: "s1" })).relations;
    const decision = { title: "pick", actor_entity: ADA, outcome_entity: ACME_W, alternative_entities: [GLOBEX] };
    const preference = { subject_entity: ADA, key: "vendor", value_entity: ACME_W, strength: 0.5 };
    const facts = { entities: ENTITIES, relations: RELATIONS, preferences: [preference] };
    await g.insert.facts({ ...facts, decisions: [{ ...decision, steps: [works!.id] }] }, { source_id: "s2" });
    return g;
  };

  for (const [rival, restated] of [
    ["WORKS_AT", false],
    ["ADVISES", false],
    ["WORKS_AT", true],
  ] as const) {
    it(`restores a survivor relation the judge retired for the merge when it unmerges (${rival}, ${restated})`, async () => {
      const capped = { type: "ADVISES", from: { types: ["Person"], max_count: 1 } };
      const relations = [{ type: "WORKS_AT" }, ...(rival === "ADVISES" ? [capped] : [])];
      const schema = { entities: [{ name: "Person" }, { name: "Company" }], relations };
      const llm: LLMClient = { generate: async ({ output }) => output.parse({ retired: [1] }) };
      const g = open({ schema, contradiction: "llm", llm, extraction: "regex" });
      const [ann, kept] = ["person:ann-smith", relationId("person:ann-smith", rival, GLOBEX)];
      const people = [{ type: "Person", name: "Ann Smith", aliases: ["Annie"] }, ENTITIES[0]!, ENTITIES[3]!];
      const old = { from_entity: ann, type: rival, to_entity: GLOBEX, event_time: "2020-01-01" };
      const own = restated ? [{ ...old, type: "WORKS_AT", to_entity: ACME }] : [];
      await g.insert.facts({ entities: people, relations: [old, ...own] }, { source_id: "a" });
      const to = rival === "ADVISES" ? GLOBEX : ACME;
      const fresh = { from_entity: "person:annie", type: "WORKS_AT", to_entity: to, event_time: "2022-01-01" };
      const annie = [{ type: "Person", name: "Annie" }];
      const res = await g.insert.facts({ entities: annie, relations: [fresh] }, { source_id: "b" });
      expect(res.warnings.map((w) => w.code)).toEqual(["entity_merged", "relation_superseded"]);
      expect((await g.relations.versions(kept))[0]!.is_current).toBe(false);
      await g.entities.unmerge(res.merges[0]!.id);
      const [back] = await g.relations.versions(kept);
      expect([back!.revision, back!.is_current, back!.invalidated_by, back!.invalidated_at]).toEqual([
        1,
        true,
        null,
        null,
      ]);
      const sources = new Set((await g.relations.list()).items.map((r) => r.from_entity));
      expect(sources).toEqual(new Set([ann, "person:annie"]));
      if (restated) {
        const acme = await g.relations.versions(relationId(ann, "WORKS_AT", ACME));
        expect(acme.map((v) => v.revision)).toEqual([1]);
      }
    });
  }

  it("moves everything to the survivor and unmerge restores it", async () => {
    const g = await graph();
    const before = (await state(g)) as [unknown, Record<string, unknown[]>];
    const res = await g.entities.merge(ACME, ACME_W);
    expect(await g.entities.get(ACME_W)).toBeNull();
    const survivor = (await g.entities.get(ACME))!;
    expect([survivor.name, [...survivor.aliases].sort()]).toEqual(["Acme", ["AW", "Acme Widgets"]]);
    expect([survivor.external_ids, survivor.properties]).toEqual([{ ticker: "AC" }, { hq: "SF", size: 5 }]);
    const entityEvidence = (await g.entities.evidence(ACME)).items.map((e) => [e.source_id, e.quote]);
    expect(sorted(entityEvidence)).toEqual([
      ["s1", null],
      ["s2", null],
    ]);
    const rels = new Map((await g.relations.list()).items.map((r) => [`${r.from_entity} ${r.type} ${r.to_entity}`, r]));
    expect([...rels.keys()].sort()).toEqual([`${ACME} PARTNER_OF ${GLOBEX}`, `${ADA} WORKS_AT ${ACME}`]);
    const works = rels.get(`${ADA} WORKS_AT ${ACME}`)!.id;
    const moved = sorted((await g.relations.evidence(works)).items.map((e) => [e.source_id, e.quote]));
    expect(moved).toEqual(before[1][relationId(ADA, "WORKS_AT", ACME_W)]!.at(-1));
    expect((await g.preferences.list()).items.map((p) => p.value_entity)).toEqual([ACME]);
    const [dec] = (await g.decisions.list()).items;
    expect([dec!.outcome_entity, dec!.steps.map((s) => s.relation_id)]).toEqual([ACME, [works]]);
    expect(res.warnings.map((w) => w.code)).toEqual(["entity_merged", "merge_self_loop"]);
    const [rec] = (await g.entities.merges(ACME)).items;
    expect([rec!.id, rec!.absorbed_id, rec!.reason, rec!.confidence]).toEqual([res.merges[0]!.id, ACME_W, "manual", 1]);
    await g.entities.unmerge(rec!.id);
    expect(await state(g)).toEqual(before);
  });

  it("keeps the survivor's own preference and decision and unmerge restores both", async () => {
    const g = open({ resolver: "exact" });
    const pref = { key: "partner", value_entity: GLOBEX, properties: { tier: "gold" } };
    const dec = { title: "pick a supplier", steps: [] };
    await g.insert.facts({
      entities: ENTITIES,
      preferences: [
        { ...pref, subject_entity: ACME, strength: 0.9 },
        { ...pref, subject_entity: ACME_W, strength: 0.1, properties: { tier: "bronze", since: 2020 } },
      ],
      decisions: [
        { ...dec, actor_entity: ACME, outcome_entity: GLOBEX, status: "active" },
        {
          ...dec,
          actor_entity: ACME_W,
          outcome_entity: ADA,
          alternative_entities: [GLOBEX],
          status: "reversed",
          summary: "dropped",
        },
      ],
    });
    const before = (await state(g)) as unknown[];
    await g.entities.merge(ACME, ACME_W);
    const [p] = (await g.preferences.list()).items;
    expect([p!.subject_entity, p!.strength, p!.properties, p!.revision]).toEqual([ACME, 0.9, { tier: "gold" }, 1]);
    const [d] = (await g.decisions.list()).items;
    expect([d!.actor_entity, d!.outcome_entity, d!.status, d!.summary]).toEqual([ACME, GLOBEX, "active", null]);
    await g.entities.unmerge((await g.entities.merges(ACME)).items[0]!.id);
    expect(((await state(g)) as unknown[]).slice(2)).toEqual(before.slice(2));
    const prefs = (await g.preferences.list()).items.map((x) => [
      x.subject_entity,
      x.strength,
      x.revision,
      x.properties,
    ]);
    expect(sorted(prefs)).toEqual(
      sorted([
        [ACME, 0.9, 1, { tier: "gold" }],
        [ACME_W, 0.1, 1, { tier: "bronze", since: 2020 }],
      ]),
    );
    const decisions = (await g.decisions.list()).items.map((x) => [
      x.actor_entity,
      x.outcome_entity,
      x.alternative_entities,
      x.status,
      x.summary,
    ]);
    expect(sorted(decisions)).toEqual(
      sorted([
        [ACME, GLOBEX, [], "active", null],
        [ACME_W, ADA, [GLOBEX], "reversed", "dropped"],
      ]),
    );
  });

  it.each([
    [ACME, "company:nope", NotFoundError, undefined],
    ["company:nope", ACME, NotFoundError, undefined],
    [ACME, ACME, ValidationError, "absorbed_id"],
    [ACME, ADA, ValidationError, "absorbed_id"],
    ["company:ghost", ACME, ValidationError, "survivor_id"],
  ])("refuses merging %s and %s", async (survivor, absorbed, error, field) => {
    const g = await graph();
    const ghost = { from_entity: ADA, type: "KNOWS", to_entity: "company:ghost" };
    await g.insert.facts({ relations: [ghost] }, { placeholders: true });
    const err = await g.entities.merge(survivor, absorbed).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(error);
    expect((err as { field?: string }).field).toBe(field);
  });

  it("keeps the values of an entity created since under the absorbed id when it unmerges", async () => {
    const g = await graph();
    const merge = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
    await g.entities.create("Acme Widgets", "Company", { external_ids: { ticker: "AW" }, properties: { hq: "LA" } });
    await g.entities.unmerge(merge.id);
    const ent = (await g.entities.get(ACME_W))!;
    expect([ent.external_ids, ent.properties]).toEqual([{ ticker: "AW" }, { hq: "LA", size: 5 }]);
  });

  const undoChain = async (g: SelfGraph, pairs: Array<[string, string]>): Promise<void> => {
    const start = await state(g);
    const ids: string[] = [];
    for (const [survivor, absorbed] of pairs) ids.push((await g.entities.merge(survivor, absorbed)).merges[0]!.id);
    const merged = await state(g);
    for (const mid of ids.slice(0, -1)) {
      const err = await g.entities.unmerge(mid).catch((e: ValidationError) => e);
      expect(err).toBeInstanceOf(ValidationError);
      expect([(err as ValidationError).code, (err as ValidationError).field]).toEqual(["merge_order", "merge_id"]);
      expect((err as ValidationError).message).toMatch(
        new RegExp(`moved what it wrote; unmerge '${ids.at(-1)}' first$`),
      );
      expect(await state(g)).toEqual(merged);
    }
    for (const mid of [...ids].reverse()) await g.entities.unmerge(mid);
    expect(await state(g)).toEqual(start);
  };

  for (const [name, second] of [
    ["other-endpoint", ["person:ada-l", ADA]],
    ["survivor", [GLOBEX, ACME]],
  ] as Array<[string, [string, string]]>) {
    it(`unmerges chained merges newest first and refuses oldest first (${name})`, async () => {
      const g = await graph();
      await g.insert.facts({ entities: [{ type: "Person", name: "Ada L" }] }, { source_id: "s3" });
      await undoChain(g, [[ACME, ACME_W], second]);
    });
  }

  it("unmerges a chain of three merges newest first", async () => {
    const g = await graph();
    await g.insert.facts({ entities: [{ type: "Company", name: "Initech" }] }, { source_id: "s3" });
    await undoChain(g, [
      [ACME, ACME_W],
      [GLOBEX, ACME],
      ["company:initech", GLOBEX],
    ]);
  });

  const ONE_EMPLOYER = {
    entities: [{ name: "Person" }, { name: "Company" }],
    relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 }, to: { types: ["Company"] } }],
  };
  const movedJob = async (): Promise<SelfGraph> => {
    const g = open({ resolver: "exact", schema: ONE_EMPLOYER, contradiction: "supersede" });
    await g.insert.facts({ entities: ENTITIES });
    await g.insert.facts({ relations: [{ ...WORKS, event_time: "2010-01-01" }] }, { source_id: "s1" });
    await g.insert.facts(
      { relations: [{ ...WORKS, to_entity: GLOBEX, event_time: "2015-01-01" }] },
      { source_id: "s2" },
    );
    return g;
  };
  const jobs = async (g: SelfGraph) =>
    sorted(
      (await g.relations.list({ from_entity: ADA, include_invalidated: true })).items.map((r) => [
        r.to_entity,
        r.is_current,
        r.event_time?.getUTCFullYear(),
      ]),
    );

  it("moves nothing back when the moved relation was deleted and stated again", async () => {
    const g = await movedJob();
    const merge = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
    await g.relations.delete(relationId(ADA, "WORKS_AT", ACME));
    const again = { from_entity: ADA, type: "WORKS_AT", to_entity: ACME, event_time: "2020-01-01" };
    await g.insert.facts({ relations: [again] }, { source_id: "s3" });
    await g.entities.unmerge(merge.id);
    const jobs = (await g.relations.list({ from_entity: ADA, include_invalidated: true })).items;
    expect(jobs.map((r) => [r.to_entity, r.is_current, r.event_time!.getUTCFullYear()]).sort()).toEqual([
      [ACME, true, 2020],
      [GLOBEX, false, 2015],
    ]);
  });

  it("refuses to unmerge over a fact written since under a moved retired id", async () => {
    const g = await movedJob();
    const merge = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
    await g.entities.create("Acme Widgets", "Company");
    await g.insert.facts({ relations: [{ ...WORKS, event_time: "2020-01-01" }] }, { source_id: "s3" });
    const held = await jobs(g);
    await expect(g.entities.unmerge(merge.id)).rejects.toBeInstanceOf(ConflictError);
    expect(await jobs(g)).toEqual(held);
  });

  it("refuses to unmerge a certified reassertion of a moved retired relation", async () => {
    const g = await movedJob();
    const merge = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
    const [back] = (
      await g.insert.facts(
        { relations: [{ ...WORKS, to_entity: ACME, event_time: "2020-01-01" }] },
        { source_id: "s3" },
      )
    ).relations;
    await g.relations.certify(back!.id, { by: "ops" });
    await expect(g.entities.unmerge(merge.id)).rejects.toMatchObject({ code: "relation_certified" });
  });

  const history = async (g: SelfGraph, rid: string) => [
    (await g.relations.versions(rid)).map((v) => [
      v.revision,
      v.is_current,
      v.event_time?.getUTCFullYear(),
      v.source_count,
    ]),
    (await g.relations.evidence(rid)).items.map((e) => e.source_id).sort(),
  ];
  const retiredByOf = async (g: SelfGraph) =>
    (await g.relations.versions(relationId(ADA, "WORKS_AT", GLOBEX))).map((v) => v.invalidated_by);

  it("leaves a retired relation stated again since on the survivor when it unmerges", async () => {
    const again = { ...WORKS, to_entity: ACME, event_time: "2020-01-01", evidence: [] };
    const [old, next] = [ACME_W, ACME].map((to) => relationId(ADA, "WORKS_AT", to)) as [string, string];
    const cases: Array<[(g: SelfGraph) => Promise<unknown>, unknown[]]> = [
      [(g) => g.insert.facts({ relations: [again] }, { source_id: "s3" }), [[[1, true, 2020, 1]], ["s3"]]],
      [
        (g) => g.insert.facts({ relations: [{ ...again, event_time: "2010-01-01" }] }, { source_id: "s3" }),
        [[[1, false, 2010, 1]], ["s3"]],
      ],
      [(g) => g.relations.create(ADA, "WORKS_AT", ACME, { event_time: "2020-01-01" }), [[[1, true, 2020, 0]], []]],
    ];
    for (const [write, kept] of cases) {
      const g = await movedJob();
      const before = await history(g, old);
      const merge = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
      await write(g);
      const later = await g.decisions.create("later", { actor_entity: ADA, steps: [next] });
      await g.entities.unmerge(merge.id);
      expect(await history(g, old)).toEqual(before);
      expect(await history(g, next)).toEqual(kept);
      expect((await g.decisions.get(later.id))!.steps.map((s) => s.relation_id)).toEqual([next]);
      const current = (kept[0] as unknown[][])[0]![1];
      expect(await retiredByOf(g)).toEqual([current ? next : null]);
    }
  });

  it("moves back a retired relation that came back without being stated again", async () => {
    const undos = [
      (g: SelfGraph) => g.relations.delete(relationId(ADA, "WORKS_AT", GLOBEX)) as Promise<unknown>,
      (g: SelfGraph) => g.sources.retire("s2") as Promise<unknown>,
    ];
    for (const undo of undos) {
      const g = open({ resolver: "exact", schema: ONE_EMPLOYER, contradiction: "supersede" });
      await g.insert.facts({ entities: ENTITIES });
      const job = { ...WORKS, evidence: [] };
      await g.insert.facts({ relations: [{ ...job, event_time: "2010-01-01" }] }, { source_id: "s1" });
      await g.insert.facts(
        { relations: [{ ...job, to_entity: GLOBEX, event_time: "2015-01-01" }] },
        { source_id: "s2" },
      );
      const merge = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
      await undo(g);
      const current = async () => (await g.relations.list({ from_entity: ADA })).items.map((r) => r.to_entity);
      expect(await current()).toEqual([ACME]);
      await g.entities.unmerge(merge.id);
      expect(await current()).toEqual([ACME_W]);
    }
  });

  it("keeps a decision step on a retired relation through a merge and back", async () => {
    const g = await movedJob();
    const [old, kept, moved] = [ACME_W, GLOBEX, ACME].map((to) => relationId(ADA, "WORKS_AT", to)) as [
      string,
      string,
      string,
    ];
    const decision = { title: "pick", actor_entity: ADA, steps: [old, kept] };
    await g.insert.facts({ decisions: [decision] }, { source_id: "s4" });
    const before = await state(g);
    const steps = async () =>
      Object.fromEntries(
        (await g.decisions.list()).items.map((d) => [d.title, d.steps.map((s) => [s.relation_id, s.to_entity])]),
      );
    const first = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
    expect(await steps()).toEqual({
      pick: [
        [moved, ACME],
        [kept, GLOBEX],
      ],
    });
    await g.entities.unmerge(first.id);
    expect(await state(g)).toEqual(before);
    const second = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
    await g.decisions.create("later", { actor_entity: ADA, steps: [moved] });
    await g.entities.unmerge(second.id);
    expect(await steps()).toEqual({
      pick: [
        [old, ACME_W],
        [kept, GLOBEX],
      ],
      later: [[old, ACME_W]],
    });
  });

  it("gives each retired preference version its own entities on unmerge and keeps a current one", async () => {
    for (const [first, second] of [
      [ACME, ACME_W],
      [ACME_W, ACME],
      [GLOBEX, ACME_W],
    ]) {
      const g = open({ resolver: "exact" });
      await g.insert.facts({ entities: ENTITIES });
      const pref = { subject_entity: ADA, key: "vendor", value_entity: ACME_W };
      await g.insert.facts({ preferences: [{ ...pref, about_entity: first }] }, { source_id: "s1" });
      const later = await g.insert.facts({ preferences: [{ ...pref, about_entity: second }] }, { source_id: "s2" });
      const pid = later.preferences[0]!.id;
      await g.sources.retire("s1");
      await g.sources.retire("s2");
      const before = await g.preferences.versions(pid);
      expect(before.map((v) => [v.about_entity, v.is_current])).toEqual([
        [second, false],
        [first, false],
      ]);
      const res = await g.entities.merge(ACME, ACME_W);
      const [moved] = res.merges[0]!.rewrites.filter((rw) => rw.kind === "preference");
      const versions = await g.preferences.versions(moved!.id);
      expect([versions.length, versions.some((v) => v.about_entity === ACME_W)]).toEqual([2, false]);
      await g.entities.unmerge(res.merges[0]!.id);
      expect(await g.preferences.versions(pid)).toEqual(before);
    }
    const g = open({ resolver: "exact" });
    await g.insert.facts({ entities: ENTITIES });
    const pref = { subject_entity: ADA, key: "vendor", value_entity: GLOBEX };
    await g.insert.facts({ preferences: [{ ...pref, about_entity: ACME_W }] }, { source_id: "s1" });
    const later = await g.insert.facts({ preferences: [{ ...pref, about_entity: ACME }] }, { source_id: "s2" });
    const now = later.preferences[0]!;
    const res = await g.entities.merge(ACME, ACME_W);
    expect(res.merges[0]!.rewrites.filter((rw) => rw.kind === "preference")).toEqual([]);
    const kept = (await g.preferences.get(now.id))!;
    expect([kept.about_entity, kept.is_current, kept.revision]).toEqual([ACME, true, now.revision]);
    expect(await g.preferences.versions(now.id)).toHaveLength(2);
  });

  it.each([undefined, "preference:vendor"])(
    "leaves a preference stated again since on the survivor (%s)",
    async (id) => {
      const g = open({ resolver: "exact" });
      await g.insert.facts({ entities: ENTITIES });
      const vendor = { subject_entity: ADA, key: "vendor", ...(id ? { id } : {}) };
      const first = { ...vendor, value_entity: ACME_W, event_time: "2010-01-01" };
      const old = (await g.insert.facts({ preferences: [first] }, { source_id: "s1" })).preferences[0]!;
      await g.sources.retire("s1");
      const history = async (pid: string) =>
        (await g.preferences.versions(pid)).map((p) => [p.value_entity, p.event_time!.getUTCFullYear(), p.is_current]);
      const before = await history(old.id);
      const res = await g.entities.merge(ACME, ACME_W);
      const again = { ...vendor, value_entity: ACME, event_time: "2020-01-01" };
      await g.insert.facts({ preferences: [again] }, { source_id: "s3" });
      await g.entities.unmerge(res.merges[0]!.id);
      expect(await history(old.id)).toEqual(before);
      expect(await history(preferenceId(ADA, "preference", "vendor", ACME))).toEqual([[ACME, 2020, true]]);
    },
  );

  it("refuses to overwrite a preference written since under a moved id", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts({ entities: ENTITIES });
    const pref = { subject_entity: ADA, key: "vendor", value_entity: ACME_W };
    const old = (await g.insert.facts({ preferences: [pref] }, { source_id: "s1" })).preferences[0]!;
    await g.sources.retire("s1");
    const res = await g.entities.merge(ACME, ACME_W);
    await g.preferences.create(ADA, "vendor", GLOBEX, { id: old.id });
    await expect(g.entities.unmerge(res.merges[0]!.id)).rejects.toThrow(ConflictError);
    const kept = (await g.preferences.get(old.id))!;
    expect([kept.value_entity, kept.is_current]).toEqual([GLOBEX, true]);
  });
}

await forEachStore("entities.merge", suite);
