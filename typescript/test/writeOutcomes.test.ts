import { expect, it, vi } from "vitest";

import type { GraphAccess } from "../src/access.js";
import type { Extractor, InsertResult } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const outcomes = (result: InsertResult) => ({
  entities: result.entities.map((r) => [r.id, r.outcome]),
  relations: result.relations.map((r) => [r.id, r.outcome]),
});

/**
 * Build facts of Ann working at Acme in a role, with more people.
 *
 * @param role (string): the role on the relation.
 * @param names (string[]): more people to add.
 * @return (object): the facts.
 */
function facts(role: string, ...names: string[]) {
  const entities = [...["Ann", ...names].map((name) => ({ type: "Person", name })), { type: "Company", name: "Acme" }];
  const relation = { from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme", properties: { role } };
  return { entities, relations: [relation] };
}

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "outcomes");

  it("reports what each insert created, updated, or left unchanged", async () => {
    const g = open();
    const first = await g.insert.facts(facts("dev"), { source_id: "crm" });
    const rid = first.relations[0]!.id;
    expect(first.status).toBe("created");
    expect(first.outcomes.entities).toEqual({ created: 2, updated: 0, unchanged: 0 });
    const again = await g.insert.facts(facts("dev"), { source_id: "crm" });
    expect(again.status).toBe("unchanged");
    expect(outcomes(again)).toEqual({
      entities: [
        ["person:ann", "unchanged"],
        ["company:acme", "unchanged"],
      ],
      relations: [[rid, "unchanged"]],
    });
    const changed = await g.insert.facts(facts("lead", "Bob"), { source_id: "crm" });
    expect(changed.status).toBe("updated");
    expect(outcomes(changed).relations).toEqual([[rid, "updated"]]);
    expect(changed.outcomes.entities).toEqual({ created: 1, updated: 0, unchanged: 2 });
    expect((await g.insert.facts(facts("lead"))).status).toBe("unchanged");
  });

  it("reports the outcome of resource writes", async () => {
    const g = open();
    const ann = await g.entities.create("Ann", "Person");
    await g.entities.create("Acme", "Company");
    const rel = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    expect([ann.outcome, rel.outcome]).toEqual(["created", "created"]);
    expect((await g.entities.update(ann.id, { properties: { age: 3 } })).outcome).toBe("updated");
    expect((await g.entities.update(ann.id, { properties: { age: 3 } })).outcome).toBe("unchanged");
    expect((await g.relations.update(rel.id, { set_properties: { role: "dev" } })).outcome).toBe("updated");
    expect((await g.entities.get(ann.id))!.outcome).toBeNull();
  });

  it("counts as created only what an insert wrote after taking the write lock", async () => {
    const g = open();
    const other = open({ namespace: g.namespace });
    const access = (g.insert as unknown as { graph: GraphAccess }).graph;
    const write = access.write.bind(access);
    vi.spyOn(access, "write").mockImplementationOnce(async (op, bump) => {
      await other.insert.facts(facts("dev"), { source_id: "crm" });
      return write(op, bump);
    });
    const result = await g.insert.facts(facts("dev"), { source_id: "crm" });
    expect([result.status, result.outcomes.entities, result.outcomes.relations!.created]).toEqual([
      "unchanged",
      { created: 0, updated: 0, unchanged: 2 },
      0,
    ]);
  });

  it("reports updated for writes that change a record without moving its timestamps", async () => {
    const schema = {
      entities: [{ name: "Person" }, { name: "Company" }],
      relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }],
    };
    const g = open({ schema });
    await g.insert.facts({
      entities: [
        { type: "Person", name: "Ann" },
        { type: "Company", name: "Acme" },
        { type: "Company", name: "Globex" },
      ],
    });
    const acme = { from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme" };
    await g.insert.facts({ relations: [acme] });
    const moved = await g.insert.facts(
      { relations: [acme, { ...acme, to_entity: "company:globex" }] },
      { contradiction: "supersede" },
    );
    expect(moved.relations.map((r) => [r.to_entity, r.is_current, r.outcome])).toEqual([
      ["company:acme", false, "updated"],
      ["company:globex", true, "created"],
    ]);
    const gid = moved.relations[1]!.id;
    expect((await g.relations.certify(gid, { by: "me" })).outcome).toBe("updated");
    expect((await g.relations.certify(gid, { by: "me" })).outcome).toBe("unchanged");
    expect((await g.relations.uncertify(gid)).outcome).toBe("updated");
    await g.entities.create("Bob", "Person");
    await g.entities.create("Robert", "Person");
    const merged = await g.entities.merge("person:bob", "person:robert");
    expect([merged.status, merged.outcomes.entities, merged.entities.map((e) => e.outcome)]).toEqual([
      "updated",
      { created: 0, updated: 1, unchanged: 0 },
      ["updated"],
    ]);
    expect(Object.keys(merged.outcomes).sort()).toEqual(["decisions", "entities", "preferences", "relations"]);
    const back = await g.entities.unmerge(merged.merges[0]!.id);
    expect([back.entity.outcome, back.survivor!.outcome]).toEqual(["created", "updated"]);
    expect((await g.entities.retype("person:bob", "Robot")).entity.outcome).toBe("updated");

    const extractor: Extractor = { extract: async () => ({ entities: [{ type: "Person", name: "Ann" }] }) };
    const texts = open({ extractor });
    await texts.insert.text("Ann.", { source_id: "doc1" });
    const skipped = await texts.insert.text("Ann.", { source_id: "doc1" });
    expect(skipped.warnings.map((w) => w.code)).toEqual(["source_unchanged"]);
    const none = { created: 0, updated: 0, unchanged: 0 };
    expect(skipped.outcomes).toEqual({ entities: none, relations: none, preferences: none, decisions: none });
  });
}

await forEachStore("outcomes", suite);
