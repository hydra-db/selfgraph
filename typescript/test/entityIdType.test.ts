import { expect, it } from "vitest";

import { ValidationError } from "../src/index.js";
import { pyRepr } from "../src/internal/py.js";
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

  it("names the entity that fails a content check", async () => {
    const cases = [
      [{ type: "Person", name: "Bad\x07Name" }, "entity name cannot contain control or surrogate characters"],
      [{ type: "Per\x07son", name: "Ann" }, "entity type cannot contain control or surrogate characters"],
      [{ type: "Source", name: "Ann" }, "entity type 'Source' is reserved for internal use"],
      [{ type: "Per`son", name: "Ann" }, "entity type cannot contain a backtick"],
      [{ id: "company:ann", type: "Person", name: "Ann" }, "id 'company:ann' does not match type 'Person'"],
      [{ type: " ", name: "" }, "entity type and name cannot be empty"],
      [{ type: "Person", name: "" }, "entity type and name cannot be empty"],
      [{ type: "Person", name: "Ann", aliases: ["A\x07"] }, "entity alias cannot contain control or surrogate"],
      [
        { type: "Person", name: "Ann", external_ids: { "k\x07": "v" } },
        "entity property and external id keys cannot contain control or surrogate characters",
      ],
    ] as const;
    for (const [bad, message] of cases) {
      const entities = Array.from({ length: 5 }, (_, i) => ({ type: "Person", name: `P${i}` }));
      entities[3] = bad as never;
      const err = await open()
        .insert.facts({ entities })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ValidationError);
      const { message: text, field, code } = err as ValidationError;
      expect([field, code]).toEqual(["entities[3]", "invalid_argument"]);
      expect(text.startsWith(message)).toBe(true);
      expect(text.endsWith(`(entities[3], type=${pyRepr(bad.type)}, name=${pyRepr(bad.name)})`)).toBe(true);
    }
  });

  it("shortens a long name in the entity error", async () => {
    const entities = [
      { type: "Person", name: "Ann" },
      { type: "Person", name: "x".repeat(5000) },
    ];
    const err = (await open()
      .insert.facts({ entities })
      .catch((e: unknown) => e)) as ValidationError;
    expect(err.field).toBe("entities[1]");
    expect(err.message.length).toBeLessThan(400);
    expect(err.message).toContain(`name='${"x".repeat(60)}...'`);
  });
});
