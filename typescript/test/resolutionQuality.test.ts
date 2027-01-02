import { expect, it } from "vitest";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "quality");

  it("rejects conflicting external ids despite alias or shared id", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts({
      entities: [
        {
          id: "person:a",
          type: "Person",
          name: "Augusta King",
          aliases: ["Ada"],
          external_ids: { crm: "A1", registry: "42" },
        },
      ],
    });
    for (const resolver of ["default", "fuzzy"] as const) {
      const incoming = { type: "Person", name: "Ada", external_ids: { crm: "a1", registry: "42" } };
      expect((await g.insert.facts({ entities: [incoming] }, { resolver })).merges).toEqual([]);
      expect(await g.maintenance.duplicateEntities()).toEqual([]);
      await g.entities.delete("person:ada");
    }
    const incoming = { type: "Person", name: "Ada", external_ids: { crm: "A1", registry: "42" } };
    let result = await g.insert.facts({ entities: [incoming] }, { resolver: "default" });
    expect(result.merges.map((m) => [m.survivor_id, m.reason])).toEqual([["person:a", "external_id"]]);
    await g.entities.unmerge(result.merges[0]!.id);
    await g.entities.delete("person:ada");
    await g.insert.facts({
      entities: [
        {
          id: "person:z",
          type: "Person",
          name: "Ada Byron",
          aliases: ["Ada"],
          external_ids: { crm: "a1", registry: "42" },
        },
      ],
    });
    incoming.external_ids.crm = "a1";
    result = await g.insert.facts({ entities: [incoming] }, { resolver: "default" });
    expect(result.merges.map((m) => [m.survivor_id, m.reason])).toEqual([["person:z", "external_id"]]);
  });

  it("rejects a lone conflicting external id without an agreeing key", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts({
      entities: [
        { id: "person:a", type: "Person", name: "Augusta King", aliases: ["Ada"], external_ids: { crm: "A1" } },
      ],
    });
    const result = await g.insert.facts(
      { entities: [{ type: "Person", name: "Ada", external_ids: { crm: "B2" } }] },
      { resolver: "default" },
    );
    expect(result.merges).toEqual([]);
    expect((await g.entities.get("person:a"))!.external_ids).toEqual({ crm: "A1" });
    expect((await g.entities.get("person:ada"))!.external_ids).toEqual({ crm: "B2" });
  });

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
