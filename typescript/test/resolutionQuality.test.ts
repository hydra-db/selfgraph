import { expect, it } from "vitest";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "quality");

  it("folds whitespace without erasing name boundaries", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts({
      entities: [
        { id: "person:a", type: "Person", name: "Augusta King", aliases: ["  ADA\u00a0\u2003Lovelace "] },
        { id: "person:b", type: "Person", name: "AdaLovelace" },
        { id: "person:c", type: "Person", name: "Ada Lovelace II" },
      ],
    });
    expect(await g.maintenance.duplicateEntities({ threshold: 1 })).toEqual([]);
    const result = await g.insert.facts(
      { entities: [{ type: "Person", name: "Ada  Lovelace" }] },
      { resolver: "default" },
    );
    expect(result.merges.map((m) => [m.survivor_id, m.reason])).toEqual([["person:a", "alias"]]);
    await g.entities.unmerge(result.merges[0]!.id);
    expect((await g.maintenance.duplicateEntities({ threshold: 1 })).map((d) => d.entities)).toEqual([
      ["person:a", "person:ada-lovelace"],
    ]);
    expect((await g.entities.get("person:b"))!.name).toBe("AdaLovelace");
    expect((await g.entities.get("person:c"))!.name).toBe("Ada Lovelace II");
  });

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
}
await forEachStore("resolution quality", suite);
