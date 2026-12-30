import { expect, it } from "vitest";
import { NotFoundError, relationId } from "../src/index.js";
import { forEachStore, freshGraphs } from "./helpers.js";

const WORKS = { from_entity: "person:bob", type: "WORKS_AT", to_entity: "company:acme" };
const NOTED = { ...WORKS, properties: { note: "SECRET" } };
const LIKES = { subject_entity: "person:bobby", key: "firm", value_entity: "company:acme" };
const FIRES = { title: "Fire Cy", actor_entity: "person:bobby", rationale: "SECRET" };

await forEachStore("erase of a source whose facts a merge moved (#2148)", (store) => {
  const open = freshGraphs(store, "erasemerge");

  it.each([
    ["bare preference", { preferences: [LIKES] }, 1],
    ["survivor's relation", { relations: [NOTED] }, 1],
    ["self-loop", { relations: [{ ...NOTED, to_entity: "person:bobby" }] }, 1],
    ["two merges", { decisions: [FIRES] }, 2],
    ["moved self-loop", { relations: [{ ...NOTED, from_entity: "person:bobby", to_entity: "person:rob" }] }, 2],
  ])("drops every merge whose record keeps a fact of the source: %s", async (name, erased, count) => {
    const g = open();
    for (const person of ["Rob", "Bob", "Bobby", "Ann", "Anna"]) await g.entities.create(person, "Person");
    await g.entities.create("Acme", "Company");
    await g.insert.facts(erased, { source_id: "hr" });
    const stated = name === "survivor's relation" ? ["person:anna", "person:bobby"] : ["person:anna"];
    const relations = stated.map((from_entity) => ({ ...WORKS, from_entity }));
    await g.insert.facts({ relations }, { source_id: "crm" });
    const [other] = (await g.entities.merge("person:ann", "person:anna")).merges;
    const merges = [(await g.entities.merge("person:bob", "person:bobby")).merges[0]!];
    if (count === 2) merges.unshift((await g.entities.merge("person:rob", "person:bob")).merges[0]!);

    await g.sources.erase("hr");
    expect(JSON.stringify(await g.exportSnapshot())).not.toContain("SECRET");
    for (const merge of merges) await expect(g.entities.unmerge(merge.id)).rejects.toThrow(NotFoundError);
    await g.entities.unmerge(other!.id);
    const current = (await g.relations.list()).items.map((r) => r.id);
    expect(current).toContain(relationId("person:anna", "WORKS_AT", "company:acme"));
    expect((await g.preferences.list()).items).toEqual([]);
    expect((await g.decisions.list()).items).toEqual([]);
  });
});
