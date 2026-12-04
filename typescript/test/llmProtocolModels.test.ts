import { expect, it } from "vitest";
import { z } from "zod";
import type { LLMClient } from "../src/index.js";
import {
  DecisionOut,
  DecisionsOut,
  EntitiesOut,
  EntityOut,
  LLMExtractor,
  PreferenceOut,
  PreferencesOut,
  RelationOut,
  RelationsOut,
  SameEntity,
  StepOut,
  Verdict,
} from "../src/index.js";

it("exports the public schemas used by custom clients", () => {
  expect(EntityOut.parse({ type: "Person", name: "Ann" }).name).toBe("Ann");
  expect(SameEntity.parse({ same: true }).same).toBe(true);
  expect(Verdict.parse({ retired: [1] }).retired).toEqual([1]);
});

it.each([false, true])("extracts all passes through public models with legacy aliases %s", async (legacy) => {
  const link = legacy
    ? { from_name: "Ann", type: "WORKS_AT", to_name: "Acme" }
    : { from_entity: "Ann", type: "WORKS_AT", to_entity: "Acme" };
  const preference = legacy
    ? { subject_name: "Ann", value_name: "Tea", about_name: "Acme" }
    : { subject_entity: "Ann", value_entity: "Tea", about_entity: "Acme" };
  const decision = legacy
    ? { actor_name: "Ann", outcome_name: "Tea", alternative_names: ["Acme"] }
    : { actor_entity: "Ann", outcome_entity: "Tea", alternative_entities: ["Acme"] };
  const replies = new Map<z.ZodType, unknown>([
    [
      EntitiesOut,
      {
        entities: [
          { type: "Person", name: "Ann" },
          { type: "Company", name: "Acme" },
          { type: "Drink", name: "Tea" },
        ],
      },
    ],
    [RelationsOut, { relations: [link] }],
    [PreferencesOut, { preferences: [{ ...preference, key: "drink" }] }],
    [DecisionsOut, { decisions: [{ ...decision, title: "Choose tea", steps: [link] }] }],
  ]);
  const client: LLMClient = {
    async generate<T>({ system, user, output }: { system: string; user: string; output: z.ZodType<T> }): Promise<T> {
      expect(typeof system).toBe("string");
      expect(typeof user).toBe("string");
      return output.parse(replies.get(output));
    },
  };
  const facts = await new LLMExtractor(client).extract({
    text: "Ann works at Acme.",
    media_type: "text/plain",
    metadata: {},
  });
  expect(facts.relations[0]).toMatchObject({ from_entity: "person:ann", to_entity: "company:acme" });
  expect(facts.preferences[0]).toMatchObject({
    subject_entity: "person:ann",
    value_entity: "drink:tea",
    about_entity: "company:acme",
  });
  expect(facts.decisions[0]).toMatchObject({
    actor_entity: "person:ann",
    outcome_entity: "drink:tea",
    alternative_entities: ["company:acme"],
  });
  expect(facts.decisions[0]!.steps.length).toBeGreaterThan(0);
});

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
