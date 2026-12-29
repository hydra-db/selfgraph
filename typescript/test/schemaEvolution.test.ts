import { expect, it } from "vitest";
import { SelfGraph } from "../src/index.js";
import type { Schema } from "../src/schema.js";
import { forEachStore, freshGraphs } from "./helpers.js";

const SCHEMA: Schema = {
  entities: [
    {
      name: "Employee",
      properties: [
        { name: "email", type: "string", required: true },
        { name: "joined", type: "datetime" },
      ],
    },
    { name: "Customer", properties: [{ name: "email", type: "string", required: true }] },
    { name: "Lead" },
  ],
};

await forEachStore("schema evolution", (spec) => {
  const open = freshGraphs(spec, "evolve");

  it("checks properties on a strict retype and migrateAttributes", async () => {
    const g = open({ schema: SCHEMA, schema_mode: "strict" });
    await g.entities.create("Dee", "Lead");
    await g.entities.create("Bob", "Employee", { properties: { email: "b@x" } });
    await expect(g.entities.retype("lead:dee", "Customer")).rejects.toMatchObject({
      code: "schema_violation",
      message: "entity customer:dee is missing required property 'email'",
    });
    expect(await g.entities.get("lead:dee")).not.toBeNull();
    for (const [action, options, message] of [
      ["default", { key: "joined", value: 5 }, "entity employee:bob property 'joined' should be datetime"],
      ["drop", { key: "email" }, "entity employee:bob is missing required property 'email'"],
    ] as const) {
      for (const dry_run of [true, false]) {
        await expect(
          g.maintenance.migrateAttributes("Employee", action, { ...options, dry_run }),
        ).rejects.toMatchObject({ code: "schema_violation", message });
      }
    }
    expect((await g.entities.get("employee:bob"))!.properties).toEqual({ email: "b@x" });
    await g.entities.update("lead:dee", { properties: { email: "d@x" } });
    expect((await g.entities.retype("lead:dee", "Customer")).entity.id).toBe("customer:dee");
  });

  it("migrates entities stored under a type that became an alias", async () => {
    const old = open({ schema: { entities: [{ name: "Person" }] } });
    await old.entities.create("Ann", "Person");
    await old.entities.create("Bob", "Person");
    const g = new SelfGraph(old.store, {
      namespace: old.namespace,
      schema: { entities: [{ name: "Employee", aliases: ["Person"] }] },
    });
    expect((await g.entities.list({ type: "Employee" })).items.map((e) => e.id)).toEqual(["person:ann", "person:bob"]);
    for (const type of ["Employee", "Person"]) {
      expect((await g.maintenance.migrateAttributes(type, "default", { key: "email", value: "x" })).entities).toBe(2);
    }
    const applied = await g.maintenance.migrateAttributes("Person", "default", {
      key: "email",
      value: "x",
      dry_run: false,
    });
    expect(applied.entities).toBe(2);
    expect((await g.entities.get("person:ann"))!.properties).toEqual({ email: "x" });
  });
});
