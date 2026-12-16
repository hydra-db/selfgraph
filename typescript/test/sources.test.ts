import { expect, it, vi } from "vitest";

import { NotFoundError, preferenceId, type RetrieveOptions, relationId, ValidationError } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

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
