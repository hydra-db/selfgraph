import { expect, it } from "vitest";

import { EntityInput, Extraction, parseOrThrow } from "../src/models.js";
import { forEachStore, freshGraphs } from "./helpers.js";

await forEachStore("semantic entity ids", (spec) => {
  const open = freshGraphs(spec, "id_type");
  it("derives omitted entity types from semantic ids", async () => {
    for (const [id, name, type, expectedId] of [
      ["person:jane", "Jane", "person", "person:jane"],
      [" Person : Jane Doe ", "Jane Doe", "person", "person:jane-doe"],
      ["Company:Acme Inc.", "Acme Inc.", "company", "company:acme-inc."],
    ] as const) {
      const given = { id, name };
      expect(parseOrThrow(EntityInput, given, "entity").type).toBe(type);
      expect(parseOrThrow(Extraction, { entities: [given] }, "facts").entities[0]?.type).toBe(type);
      expect(given).toEqual({ id, name });
      const graph = open();
      const entity = (await graph.insert.facts({ entities: [given] })).entities[0]!;
      expect([entity.id, entity.type, entity.name]).toEqual([expectedId, type, name]);
      const explicit = (await graph.insert.facts({ entities: [{ ...given, type }] })).entities[0]!;
      expect(explicit.id).toBe(entity.id);
      await expect(graph.insert.facts({ entities: [{ ...given, type: "Other" }] })).rejects.toThrow(
        "does not match type",
      );
      for (const bad of ["jane", ":jane", "person:"]) {
        await expect(graph.insert.facts({ entities: [{ id: bad, name }] })).rejects.toThrow("type:name");
        await expect(graph.insert.facts({ entities: [{ id: bad, type: "Person", name }] })).rejects.toThrow(
          "type:name",
        );
      }
      const derived = (await graph.insert.facts({ entities: [{ type: "Person", name: "Jane Doe" }] })).entities[0]!;
      expect(derived.id).toBe("person:jane-doe");
    }
  });
});
