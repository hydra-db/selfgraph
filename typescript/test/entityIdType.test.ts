import { expect, it } from "vitest";

import { EntityInput, Extraction, parseOrThrow } from "../src/models.js";
import { forEachStore, freshGraphs } from "./helpers.js";

await forEachStore("semantic entity ids", (spec) => {
  const open = freshGraphs(spec, "id_type");
  it("locates entity content errors in a facts batch", async () => {
    const graph = open();
    const first = { type: "Person", name: "Ann" };
    for (const bad of [
      { type: "Source", name: "Bob" },
      { type: "Person", name: "Bob", id: "company:bob" },
      { type: "Person", name: "Bob", aliases: ["B\x07"] },
      { type: "Person", name: "Bob", external_ids: { "k\x07": "v" } },
      { type: "Person", name: "" },
    ]) {
      await expect(graph.insert.facts({ entities: [first, bad] })).rejects.toMatchObject({
        code: "invalid_argument",
        field: "entities[1]",
        message: expect.stringContaining(`(type='${bad.type}', name='${bad.name}')`),
      });
    }
    const facts = { entities: [first, { type: "Person", name: `B\x07${"x".repeat(50)}` }] };
    await expect(graph.insert.text("Text", { facts })).rejects.toMatchObject({
      field: "entities[1]",
      message: `entity name cannot contain control or surrogate characters (type='Person', name='B\\x07${"x".repeat(38)}...')`,
    });
  });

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
