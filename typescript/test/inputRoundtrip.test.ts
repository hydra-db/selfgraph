import { expect, it } from "vitest";

import { parseOrThrow } from "../src/models.js";
import { RelationType, Schema } from "../src/schema.js";

it("reloads aliased relation endpoints without changing wire keys", () => {
  const relation = parseOrThrow(RelationType, { type: "KNOWS", from_: { max_count: 1 } }, "relation type");
  expect(relation.from.max_count).toBe(1);
  expect(RelationType.parse(relation)).toEqual(relation);
  expect(relation).not.toHaveProperty("from_");
  const schema = parseOrThrow(Schema, { relations: [{ type: "KNOWS", from_: { max_count: 1 } }] }, "schema");
  expect(schema.relations[0]?.from.max_count).toBe(1);
  expect(Schema.parse(schema)).toEqual(schema);
  expect(() => parseOrThrow(Schema, { relations: [{ type: "KNOWS", from_: { max_count: "1" } }] }, "schema")).toThrow(
    "relations[0].from_.max_count: expected number",
  );
  expect(() => parseOrThrow(Schema, { relations: [{ type: "KNOWS", from_: { max: 1 } }] }, "schema")).toThrow(
    "unknown key 'max' in schema.relations[0].from_",
  );
  expect(() => parseOrThrow(Schema, { relations: [{ type: "KNOWS", from: {}, from_: {} }] }, "schema")).toThrow(
    "unknown key 'from_' in schema.relations[0]; did you mean 'from'?",
  );
});
