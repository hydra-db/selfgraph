import { expect, it, vi } from "vitest";

import {
  decisionId,
  NotFoundError,
  preferenceId,
  type RetrieveOptions,
  relationId,
  ValidationError,
} from "../src/index.js";
import { forEachStore, freshGraphs, SINGLE_EMPLOYER, type StoreSpec } from "./helpers.js";

const PEOPLE = [
  { type: "Person", name: "Ann" },
  { type: "Company", name: "Acme" },
  { type: "Company", name: "Globex" },
];
const WORKS = { from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme" };
const ADVISES = { from_entity: "person:ann", type: "ADVISES", to_entity: "company:globex" };

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "sources");

  it("lists, gets, and retires what one source wrote", async () => {
    const g = open();
    const first = await g.insert.facts({ entities: PEOPLE, relations: [WORKS, ADVISES] }, { source_id: "crm" });
    await g.insert.facts({ entities: PEOPLE.slice(0, 2), relations: [WORKS] }, { source_id: "wiki" });
    const works = relationId(WORKS.from_entity, WORKS.type, WORKS.to_entity);
    const advises = relationId(ADVISES.from_entity, ADVISES.type, ADVISES.to_entity);

    const page = await g.sources.list({ limit: 1 });
    expect(page.items.map((s) => s.source_id)).toEqual(["crm"]);
    const rest = await g.sources.list({ limit: 1, cursor: page.next_cursor });
    expect([rest.items.map((s) => s.id), rest.next_cursor]).toEqual([["source:wiki"], null]);
    const crm = page.items[0]!;
    expect([crm.entities, crm.relations, crm.preferences, crm.decisions]).toEqual([3, 2, 0, 0]);
    expect([crm.source_version, crm.versions[0]!.id]).toEqual([first.source_version, first.source_version]);
    expect([crm.created_at, crm.retired_at]).toEqual([first.created_at, null]);

    const at = new Date();
    const result = await g.sources.retire("crm", { at });
    expect([result.source_id, result.source_diff.retired]).toEqual(["crm", [advises]]);
    expect(result.warnings.map((w) => [w.code, w.source_id])).toEqual([["fact_retired_by_source", "crm"]]);
    expect(await g.relations.get(advises)).toBeNull();
    expect((await g.relations.get(works))!.source_count).toBe(1);

    const related = async (when: RetrieveOptions = {}) =>
      (await g.retrieve(null, { entity_ids: ["person:ann"], ...when })).subgraph.relations.map((r) => r.id).sort();
    expect(await related({ as_of: first.created_at })).toEqual([works, advises].sort());
    expect(await related()).toEqual([works]);
    const gone = (await g.sources.get("crm"))!;
    expect([gone.source_version, gone.retired_at, gone.entities, gone.relations]).toEqual([null, at, 0, 0]);
    expect(gone.versions).toHaveLength(1);
    expect((await g.sources.get("wiki"))!.relations).toBe(1);
    const again = await g.sources.retire("crm");
    expect([again.source_diff.retired, again.warnings]).toEqual([[], []]);
  });

  it("erases what only one source backs, with a dry run first", async () => {
    const g = open();
    const liked = { subject_entity: "person:ann", key: "company", value_entity: "company:globex" };
    const facts = { entities: PEOPLE, relations: [WORKS, ADVISES], preferences: [liked] };
    const first = await g.insert.text("Ann advises Globex and likes it.", { source_id: "crm", facts });
    await g.insert.facts({ entities: PEOPLE.slice(0, 2), relations: [WORKS] }, { source_id: "wiki" });
    const works = relationId(WORKS.from_entity, WORKS.type, WORKS.to_entity);
    const advises = relationId(ADVISES.from_entity, ADVISES.type, ADVISES.to_entity);
    const likedId = preferenceId("person:ann", "preference", "company", "company:globex");

    expect((await g.search("advises Globex", { kinds: ["passage"] })).hits).not.toEqual([]);
    const plan = await g.sources.erase("crm", { dry_run: true });
    expect(plan.erased).toEqual([advises, likedId, "company:globex"].sort());
    expect([plan.dry_run, plan.source_versions, plan.passages, plan.deleted_entities]).toEqual([true, 1, 1, 0]);
    expect(await g.relations.get(advises)).not.toBeNull();

    const done = await g.sources.erase("crm");
    expect([done.dry_run, done.erased, done.evidence]).toEqual([false, plan.erased, plan.evidence]);
    expect([done.deleted_entities, done.deleted_relation_versions, done.deleted_preference_versions]).toEqual([
      1, 1, 1,
    ]);
    expect(await g.sources.get("crm")).toBeNull();
    expect((await g.sources.list()).items.map((s) => s.source_id)).toEqual(["wiki"]);
    await expect(g.relations.versions(advises)).rejects.toThrow("does not exist");
    expect(await g.entities.get("company:globex")).toBeNull();
    expect((await g.relations.get(works))!.source_count).toBe(1);
    expect((await g.entities.get("person:ann"))!.source_count).toBe(1);
    const past = await g.retrieve(null, { entity_ids: ["person:ann"], as_of: first.created_at });
    expect(past.subgraph.relations.map((r) => r.id)).toEqual([works]);
    expect((await g.search("advises Globex", { kinds: ["passage"] })).hits).toEqual([]);
    await expect(g.sources.erase("crm")).rejects.toThrow("Source 'crm' does not exist");
    await expect(g.sources.erase("wiki", { dry_run: "yes" as never })).rejects.toThrow("dry_run must be a boolean");
  });

  it("takes back the values only the erased source wrote", async () => {
    const g = open();
    const secret = "SSN-987-65-4321";
    const knows = { from_entity: "person:ann", type: "KNOWS", to_entity: "person:bob" };
    const bob = { type: "Person", name: "Bob" };
    const smith = { type: "Person", name: "A. Smith" };
    const wikiAnn = { type: "Person", name: "Ann", properties: { team: "blue", city: "Paris" } };
    const wiki = { entities: [wikiAnn, bob, smith], relations: [{ ...knows, properties: { since: "2019" } }] };
    await g.insert.facts(wiki, { source_id: "wiki" });
    const ann = {
      type: "Person",
      name: "Ann",
      aliases: [`Annie ${secret}`],
      properties: { ssn: secret, team: "red", city: "Paris", desk: "4B" },
    };
    const alias = { ...smith, properties: { pin: `pin ${secret}` } };
    const note = { note: secret, since: "2019" };
    const crm = {
      entities: [ann, bob, alias, PEOPLE[1]!],
      relations: [
        { ...knows, properties: note },
        { ...WORKS, properties: { note: secret } },
      ],
    };
    await g.insert.facts(crm, { source_id: "crm" });
    await g.entities.merge("person:ann", "person:a-smith");
    await g.entities.update("person:ann", { properties: { desk: "5C" } });

    await g.sources.erase("crm");
    const kept = (await g.entities.get("person:ann"))!;
    expect([kept.aliases, kept.properties]).toEqual([["A. Smith"], { team: "blue", city: "Paris", desk: "5C" }]);
    const versions = await g.relations.versions(relationId(knows.from_entity, knows.type, knows.to_entity));
    expect(new Set(versions.map((v) => v.properties.note))).toEqual(new Set([undefined]));
    expect(versions.every((v) => v.properties.since === "2019")).toBe(true);
    expect((await g.search(secret)).hits).toEqual([]);
    expect((await g.retrieve(`Ann ${secret}`)).context).not.toContain(secret);
    expect(JSON.stringify(await g.diff("2000-01-01"))).not.toContain(secret);
  });

  it.each(["retire", "replace", "sync"])("takes back the aliases only a withdrawn source added: %s", async (mode) => {
    const g = open();
    const ann = PEOPLE[0]!;
    await g.entities.create("Ann", "Person", { aliases: ["Annie"] });
    const named = { entities: [{ ...ann, aliases: ["Bob Stone", "Annie", "Nan"] }] };
    await g.insert.text("Ann, also Bob Stone, Annie or Nan.", { source_id: "crm", facts: named });
    await g.insert.facts({ entities: [{ ...ann, aliases: ["nan"] }] }, { source_id: "wiki" });

    if (mode === "retire") await g.sources.retire("crm");
    else if (mode === "sync") await g.insert.sync({ crm: "" });
    else {
      const facts = { entities: [ann] };
      const [entity] = (await g.insert.text("Ann.", { source_id: "crm", facts, replace_source: true })).entities;
      expect([entity!.aliases, entity!.outcome]).toEqual([["Annie", "Nan", "nan"], "updated"]);
    }
    expect((await g.entities.get("person:ann"))!.aliases).toEqual(["Annie", "Nan", "nan"]);
    await g.insert.facts({
      entities: [{ type: "Person", name: "Bob Stone" }, PEOPLE[1]!],
      relations: [{ ...WORKS, from_entity: "person:bob-stone" }],
    });
    expect((await g.relations.list()).items.map((r) => r.from_entity)).toEqual(["person:bob-stone"]);

    await g.sources.retire("wiki");
    expect((await g.entities.get("person:ann"))!.aliases).toEqual(["Annie"]);
  });

  it("keeps an alias written by hand after its source was retired", async () => {
    const g = open();
    const named = { entities: [{ ...PEOPLE[0]!, aliases: ["Annie"] }] };
    await g.insert.facts(named, { source_id: "crm" });
    await g.sources.retire("crm");
    expect((await g.entities.get("person:ann"))!.aliases).toEqual([]);
    await g.entities.update("person:ann", { aliases: ["Annie"] });
    await g.insert.facts(named, { source_id: "wiki" });
    await g.sources.retire("wiki");
    expect((await g.entities.get("person:ann"))!.aliases).toEqual(["Annie"]);
  });

  it("keeps the aliases a merged entity brought when its source is retired", async () => {
    const g = open();
    const lee = { type: "Person", name: "A Lee", aliases: ["Annie", "Al"] };
    await g.insert.facts({ entities: [lee] }, { source_id: "crm" });
    await g.entities.create("Ann", "Person", { aliases: ["Annie"] });
    await g.entities.merge("person:ann", "person:a-lee");
    await g.sources.retire("crm");
    expect((await g.entities.get("person:ann"))!.aliases).toEqual(["Annie", "Al", "A Lee"]);
  });

  it.each([false, true])("keeps an alias that names a merged entity, merged again: %s", async (again) => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.create("Bob Stone", "Person", { aliases: ["Bobby"] });
    const bob = { type: "Person", name: "Bob Stone" };
    const named = { entities: [{ ...PEOPLE[0]!, aliases: ["Bob Stone", "Bobby", "Nan"] }, bob] };
    await g.insert.text("Ann, also Bob Stone.", { source_id: "crm", facts: named });
    await g.entities.merge("person:ann", "person:bob-stone");
    if (again) {
      await g.entities.create("Carol", "Person");
      await g.entities.merge("person:carol", "person:ann");
    }
    await g.sources.retire("crm");
    const kept = again ? "person:carol" : "person:ann";
    const names = again ? ["Ann", "Bob Stone", "Bobby", "Nan"] : ["Bob Stone", "Bobby"];
    expect([...(await g.entities.get(kept))!.aliases].sort()).toEqual(names);
    expect((await g.insert.facts({ entities: [bob] })).entities[0]!.id).toBe(kept);
  });

  it("keeps an entity entities.create made and drops the merges that moved the source", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.create("Bob", "Person");
    await g.insert.facts({ entities: PEOPLE.slice(0, 2), relations: [WORKS] }, { source_id: "crm" });
    await g.insert.facts({ entities: [{ type: "Person", name: "Robert" }] }, { source_id: "crm" });
    const merge = (await g.entities.merge("person:bob", "person:robert")).merges[0]!.id;

    const done = await g.sources.erase("crm");
    expect(done.erased).toEqual([relationId(WORKS.from_entity, WORKS.type, WORKS.to_entity), "company:acme"].sort());
    const kept = await Promise.all(["person:ann", "person:bob"].map((eid) => g.entities.get(eid)));
    expect(kept.map((e) => e!.source_count)).toEqual([0, 0]);
    expect(await g.entities.get("company:acme")).toBeNull();
    expect((await g.entities.merges("person:bob")).items).toEqual([]);
    await expect(g.entities.unmerge(merge)).rejects.toThrow("does not exist");
    expect(await g.entities.get("person:robert")).toBeNull();
  });

  it("brings back what an erased source superseded from its own start", async () => {
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    const acme = relationId(WORKS.from_entity, WORKS.type, WORKS.to_entity);
    const globex = { ...WORKS, to_entity: "company:globex" };
    await g.insert.facts(
      { entities: PEOPLE.slice(0, 2), relations: [WORKS] },
      { source_id: "hr", event_time: "2020-01-01" },
    );
    await g.insert.facts(
      { entities: [PEOPLE[0]!, PEOPLE[2]!], relations: [globex] },
      { source_id: "bad", event_time: "2022-01-01" },
    );

    const done = await g.sources.erase("bad");
    const globexId = relationId(globex.from_entity, globex.type, globex.to_entity);
    expect([done.erased, done.restored_relations]).toEqual([[globexId, "company:globex"].sort(), 1]);
    const current = (await g.relations.get(acme))!;
    expect([current.is_current, current.event_time!.toISOString().slice(0, 10)]).toEqual([true, "2020-01-01"]);
    const seen = (await g.retrieve(null, { entity_ids: ["person:ann"], as_of: "2023-06-01" })).subgraph.relations;
    expect(seen.map((r) => r.id)).toEqual([acme]);
  });

  it("keeps a preference context and previews the decisions an erase takes", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE, relations: [ADVISES] }, { source_id: "crm" });
    const advises = relationId(ADVISES.from_entity, ADVISES.type, ADVISES.to_entity);
    const liked = { subject_entity: "person:ann", key: "company", value_entity: "company:acme" };
    await g.insert.facts({ preferences: [{ ...liked, about_entity: "company:globex" }] }, { source_id: "wiki" });
    await g.insert.facts({ decisions: [{ title: "Pick adviser", steps: [advises] }] }, { source_id: "wiki" });

    const plan = await g.sources.erase("crm", { dry_run: true });
    expect(plan.erased).toEqual([advises, decisionId(null, "Pick adviser")].sort());
    const done = await g.sources.erase("crm");
    expect([done.erased, done.deleted_decisions, done.deleted_entities]).toEqual([plan.erased, 1, 0]);
    expect(await g.entities.get("company:globex")).not.toBeNull();
    expect((await g.preferences.list()).items.map((p) => p.about_entity)).toEqual(["company:globex"]);
  });

  it("erases a Constructor entity and refuses a null dry_run", async () => {
    const g = open();
    await g.insert.facts({ entities: [{ type: "Constructor", name: "Ann" }] }, { source_id: "crm" });
    await expect(g.sources.erase("crm", { dry_run: null as never })).rejects.toThrow("dry_run must be a boolean");
    expect((await g.sources.erase("crm", { dry_run: true })).erased).toEqual(["constructor:ann"]);
    expect((await g.sources.erase("crm")).deleted_entities).toBe(1);
  });

  it("rejects an unknown source and a future time", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE.slice(0, 1) }, { source_id: "crm" });
    expect(await g.sources.get("nope")).toBeNull();
    await expect(g.sources.retire("nope")).rejects.toThrow(NotFoundError);
    await expect(g.sources.retire("nope")).rejects.toThrow("Source 'nope' does not exist");
    await expect(g.sources.retire("crm", { at: new Date(Date.now() + 86_400_000) })).rejects.toThrow(
      /is in the future/,
    );
    await expect(g.sources.get(" ")).rejects.toThrow(ValidationError);
    await expect(g.sources.retire("crm", { mode: "erase" } as never)).rejects.toThrow(/unknown option/);
    expect((await g.sources.get("crm"))!.source_version).not.toBeNull();
  });

  it.runIf(!spec.transactional)("finishes a retire that failed partway when it is retried", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE, relations: [WORKS, ADVISES] }, { source_id: "crm" });
    await g.insert.facts({ entities: PEOPLE.slice(0, 2), relations: [WORKS] }, { source_id: "wiki" });
    const upsert = g.store.upsertNodes.bind(g.store);
    const crash = vi.spyOn(g.store, "upsertNodes").mockImplementation(async (ns, label, ...rest) => {
      if (label === "Entity") throw new Error("crash");
      return upsert(ns, label, ...rest);
    });
    await expect(g.sources.retire("crm")).rejects.toThrow("crash");
    crash.mockRestore();
    await g.sources.retire("crm");
    expect((await g.relations.get(relationId(WORKS.from_entity, WORKS.type, WORKS.to_entity)))!.source_count).toBe(1);
    expect((await g.entities.get("person:ann"))!.source_count).toBe(1);
    expect(await g.relations.get(relationId(ADVISES.from_entity, ADVISES.type, ADVISES.to_entity))).toBeNull();
    expect((await g.sources.get("crm"))!.source_version).toBeNull();
  });
  it("does not re-report a retirement on same-text replace when the displaced relation lost support", async () => {
    const g = open({
      schema: {
        entities: [{ name: "Person" }, { name: "Company" }],
        relations: [{ type: "WORKS_AT" }, { type: "ADVISES", from: { types: ["Person"], max_count: 1 } }],
      },
      contradiction: "supersede",
    });
    const oldco = { type: "Company", name: "Oldco" };
    const initech = { type: "Company", name: "Initech" };
    const oldRel = { ...ADVISES, to_entity: "company:oldco" };
    const newRel = { ...ADVISES, to_entity: "company:initech" };
    const oldId = relationId(oldRel.from_entity, oldRel.type, oldRel.to_entity);
    const newId = relationId(newRel.from_entity, newRel.type, newRel.to_entity);
    const globex = { ...WORKS, to_entity: "company:globex" };
    const text = "Ann works at Globex and advises Initech.";
    await g.insert.text("Ann advises Oldco.", {
      source_id: "doc0",
      event_time: "2010-01-01",
      facts: { entities: [PEOPLE[0]!, oldco], relations: [oldRel] },
    });
    await g.insert.text(text, {
      source_id: "doc2",
      replace_source: true,
      event_time: "2024-01-01",
      facts: { entities: [PEOPLE[0]!, PEOPLE[2]!, initech], relations: [globex, newRel] },
    });
    expect((await g.relations.versions(oldId))[0]?.invalidated_by).toBe(newId);
    await g.sources.retire("doc0");

    const record = () =>
      g.insert.text(text, {
        source_id: "doc2",
        replace_source: true,
        facts: { entities: [PEOPLE[0]!, PEOPLE[2]!], relations: [globex] },
      });

    expect((await record()).source_diff?.retired).toEqual([newId]);
    const retried = await record();
    expect(retried.source_diff?.retired).toEqual([]);
    expect(retried.warnings.map((w) => w.code)).not.toContain("fact_retired_by_source");
    expect(await g.relations.get(oldId)).toBeNull();
    expect(await g.relations.get(newId)).toBeNull();
  });

  it("finishes restoring displaced facts on retire or replace retry", async () => {
    const schema = {
      entities: [{ name: "Person" }, { name: "Company" }],
      relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }, { type: "ADVISES" }],
    };
    const globex = { from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:globex" };
    const acmeId = relationId(WORKS.from_entity, WORKS.type, WORKS.to_entity);
    const globexId = relationId(globex.from_entity, globex.type, globex.to_entity);
    for (const mode of ["retire", "replace", "restated"] as const) {
      const g = open({ schema, contradiction: "supersede" });
      await g.insert.text("Ann works at Acme.", {
        source_id: "doc1",
        event_time: "2020-01-01",
        facts: { entities: PEOPLE.slice(0, 2), relations: [WORKS] },
      });
      if (mode === "restated") {
        const initech = { type: "Company", name: "Initech" };
        const initechRel = { from_entity: "person:ann", type: "ADVISES", to_entity: "company:initech" };
        const initechId = relationId(initechRel.from_entity, initechRel.type, initechRel.to_entity);

        const first = await g.insert.text("Ann works at Globex and advises Initech.", {
          source_id: "doc2",
          replace_source: true,
          event_time: "2024-01-01",
          facts: { entities: [PEOPLE[0]!, PEOPLE[2]!, initech], relations: [globex, initechRel] },
        });
        const second = await g.insert.text("Ann works at Globex and advises Initech.", {
          source_id: "doc2",
          replace_source: true,
          event_time: "2024-06-01",
          facts: { entities: [PEOPLE[0]!, PEOPLE[2]!], relations: [globex] },
        });
        expect(second.source_diff?.retired).toEqual([initechId]);
        const versionsAfterSecond = await g.relations.versions(initechId);
        expect(versionsAfterSecond).toHaveLength(1);
        const retiredAt = versionsAfterSecond[0]!.invalidated_at;
        expect(retiredAt).not.toBeNull();
        expect(versionsAfterSecond[0]!.invalidated_by).toBe(first.source_version);

        const third = await g.insert.text("Ann works at Globex.", {
          source_id: "doc2",
          replace_source: true,
          event_time: "2024-09-01",
          facts: { entities: [PEOPLE[0]!, PEOPLE[2]!], relations: [globex] },
        });
        expect(third.source_diff?.retired).toEqual([]);
        expect(third.warnings.filter((w) => w.code === "fact_retired_by_source")).toEqual([]);
        const versionsAfterThird = await g.relations.versions(initechId);
        expect(versionsAfterThird).toHaveLength(1);
        expect(versionsAfterThird[0]!.invalidated_at?.getTime()).toBe(retiredAt!.getTime());
        expect(versionsAfterThird[0]!.invalidated_by).toBe(first.source_version);
      } else {
        await g.insert.text("Ann works at Globex.", {
          source_id: "doc2",
          event_time: "2024-01-01",
          facts: { entities: [PEOPLE[0]!, PEOPLE[2]!], relations: [globex] },
        });
      }
      const act = () =>
        mode === "retire"
          ? g.sources.retire("doc2")
          : g.insert.text(mode === "restated" ? "Ann works at Globex." : "Ann moved on.", {
              source_id: "doc2",
              replace_source: true,
              facts: { entities: PEOPLE.slice(0, 1), relations: [] },
            });
      if (!spec.transactional) {
        const original = g.store.createEdges.bind(g.store);
        const crash = vi.spyOn(g.store, "createEdges").mockImplementation(async (ns, fromLabel, toLabel, rows) => {
          if (rows.some((row) => row[3].id === acmeId)) throw new Error("store disconnected");
          return original(ns, fromLabel, toLabel, rows);
        });
        await expect(act()).rejects.toThrow("store disconnected");
        crash.mockRestore();
      }
      const retried = await act();
      expect(retried.source_diff?.retired).toEqual([globexId]);
      if (mode === "restated") expect((await act()).source_diff?.retired).toEqual([]);
      expect((await g.relations.list()).items.map((r) => r.to_entity)).toEqual(["company:acme"]);
      expect(await g.relations.get(globexId)).toBeNull();
      expect((await g.sources.get("doc2"))!.source_version !== null).toBe(mode !== "retire");
    }
  });
  it.runIf(!spec.transactional)(
    "keeps the retirement time when preference stance restore is retried later",
    async () => {
      const g = open();
      const liked = {
        subject_entity: "person:ann",
        key: "company",
        value_entity: "company:acme",
        stance: "preference" as const,
      };
      const avoided = { ...liked, stance: "disinterest" as const };
      await g.insert.text("Ann prefers Acme.", {
        source_id: "doc1",
        event_time: "2020-01-01",
        facts: { entities: PEOPLE.slice(0, 2), preferences: [liked] },
      });
      await g.insert.text("Ann avoids Acme.", {
        source_id: "doc2",
        event_time: "2024-01-01",
        facts: { entities: PEOPLE.slice(0, 2), preferences: [avoided] },
      });
      const likedId = preferenceId("person:ann", "preference", "company", "company:acme");
      const t1 = new Date(Math.floor(Date.now() / 1000) * 1000 - 2 * 3600_000);
      const t2 = new Date(t1.getTime() + 3600_000);
      const between = new Date(t1.getTime() + 1800_000);

      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(t1);
        const original = g.store.createEdges.bind(g.store);
        const crash = vi.spyOn(g.store, "createEdges").mockImplementation(async (ns, fromLabel, toLabel, rows) => {
          if (rows.some((row) => row[3].id === likedId)) throw new Error("store disconnected");
          return original(ns, fromLabel, toLabel, rows);
        });
        await expect(g.sources.retire("doc2")).rejects.toThrow("store disconnected");
        crash.mockRestore();

        vi.setSystemTime(t2);
        await g.sources.retire("doc2");

        const restored = await g.preferences.get(likedId);
        expect(restored).not.toBeNull();
        expect(restored!.event_time?.getTime()).toBe(t1.getTime());
        expect((await g.retrieve("Ann", { as_of: between })).context).toContain("prefers Acme");
      } finally {
        vi.useRealTimers();
      }
    },
  );
}

await forEachStore("sources", suite);
