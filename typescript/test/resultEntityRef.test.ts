import { expect, it } from "vitest";
import type { EntityMatch, Neighbor, PathStep, RetrievalSeed, SearchHit } from "../src/index.js";
import { forEachStore, freshGraphs } from "./helpers.js";

await forEachStore("result entity references", (spec) => {
  const open = freshGraphs(spec, "result-entity");
  it("shares the entity accessor across result item models", async () => {
    const graph = open();
    const entity = await graph.entities.create("Ada", "Person");
    const other = await graph.entities.create("Engine", "Machine");
    const relation = await graph.relations.create(other.id, "BUILT_BY", entity.id);
    const seed = (await graph.retrieve(null, { entity_ids: [entity.id] })).seeds[0]!;
    const items: Array<RetrievalSeed | SearchHit | Neighbor | EntityMatch | PathStep> = [
      seed,
      { kind: "entity", id: entity.id, score: 1, entity, matched: [], passage: null },
      { entity, distance: 1 },
      { entity, score: 1, matched: "name" },
      { entity, relation, direction: "out" },
    ];
    expect(items.map((item) => item.entity?.id)).toEqual(Array(5).fill(entity.id));
    expect(seed.id).toBe(seed.entity!.id);
  });
});
