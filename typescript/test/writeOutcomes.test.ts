import { expect, it, vi } from "vitest";

import type { GraphAccess } from "../src/access.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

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
}

await forEachStore("outcomes", suite);
