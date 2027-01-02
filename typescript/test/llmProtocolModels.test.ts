import { expect, it } from "vitest";
import { z } from "zod";
import { DecisionOut, PreferenceOut, RelationOut, StepOut } from "../src/index.js";

it("publishes canonical schemas and prefers canonical fields over legacy aliases", () => {
  const item: RelationOut = RelationOut.parse({
    from_entity: "Ann",
    from_name: "Wrong",
    type: "KNOWS",
    to_entity: "Bob",
    to_name: "Wrong",
  });
  expect(item.from_entity).toBe("Ann");
  expect(item.to_entity).toBe("Bob");
  for (const [schema, fields] of [
    [RelationOut, ["from_entity", "to_entity"]],
    [StepOut, ["from_entity", "to_entity"]],
    [PreferenceOut, ["subject_entity", "value_entity", "about_entity"]],
    [DecisionOut, ["actor_entity", "outcome_entity", "alternative_entities"]],
  ] as const) {
    const properties = z.toJSONSchema(schema).properties;
    for (const field of fields) expect(properties).toHaveProperty(field);
  }
});
