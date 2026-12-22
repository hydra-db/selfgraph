import { expect, it } from "vitest";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "quality");

  it("rejects a same id upsert with conflicting external ids", async () => {
    const g = open({ resolver: "default" });
    await g.insert.facts({
      entities: [{ type: "Person", name: "Robert", external_ids: { crm: "A", registry: "42" } }],
    });
    await expect(
      g.insert.facts({ entities: [{ type: "Person", name: "Robert", external_ids: { crm: "B", registry: "42" } }] }),
    ).rejects.toMatchObject({ code: "external_id_conflict", field: "entities[0].external_ids.crm" });
    expect((await g.entities.get("person:robert"))!.external_ids).toEqual({ crm: "A", registry: "42" });
  });

  it("rejects a batch reuse that carries a conflicting external id", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts({
      entities: [{ id: "person:robert", type: "Person", name: "Robert", aliases: ["Bob"], external_ids: { crm: "A" } }],
    });
    await expect(
      g.insert.facts(
        {
          entities: [
            { type: "Person", name: "Bob" },
            { type: "Person", name: "Bob", external_ids: { crm: "B" } },
          ],
        },
        { resolver: "default" },
      ),
    ).rejects.toMatchObject({ code: "external_id_conflict" });
    expect((await g.entities.get("person:robert"))!.external_ids).toEqual({ crm: "A" });
  });
}
await forEachStore("resolution quality", suite);
