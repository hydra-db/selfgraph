import { expect, it, vi } from "vitest";

import { NotFoundError, type RetrieveOptions, relationId, ValidationError } from "../src/index.js";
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
}

await forEachStore("sources", suite);
