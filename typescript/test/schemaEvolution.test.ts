import { expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { SelfGraph } from "../src/index.js";
import type { Schema } from "../src/schema.js";
import { forEachStore, freshGraphs, tempKuzu, uniqueNs } from "./helpers.js";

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

  it("reports property warnings on a warn retype", async () => {
    const g = open({ schema: SCHEMA });
    await g.entities.create("Dee", "Lead");
    const result = await g.entities.retype("lead:dee", "Customer");
    expect(result.entity.id).toBe("customer:dee");
    expect(result.warnings.map((w) => w.code)).toEqual(["missing_required_property"]);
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

  it("matches relations stored under a type that became an alias in every relation type filter", async () => {
    const old = open({ schema: { relations: [{ type: "EMPLOYED_BY" }] } });
    const people = ["Ann", "Bob"].map((name) => ({ name, type: "Person" }));
    await old.insert.facts({ entities: [...people, { name: "Acme", type: "Company" }] });
    for (const [who, rtype] of [
      ["ann", "EMPLOYED_BY"],
      ["bob", "WORKS_AT"],
      ["bob", "KNOWS"],
    ]) {
      await old.relations.create(`person:${who}`, rtype!, rtype === "KNOWS" ? "person:ann" : "company:acme");
    }
    const g = new SelfGraph(old.store, {
      namespace: old.namespace,
      schema: { relations: [{ type: "WORKS_AT", aliases: ["employed by"] }] },
    });
    const employed = (await g.relations.list()).items
      .filter((r) => r.type !== "KNOWS")
      .map((r) => r.id)
      .sort();
    for (const type of ["EMPLOYED_BY", "WORKS_AT", "works at"]) {
      for (const window of [{}, { include_invalidated: true }, { valid_from: "2000-01-01" }]) {
        expect((await g.relations.list({ type, ...window })).items.map((r) => r.id)).toEqual(employed);
      }
      expect((await g.relations.list({ type, limit: 1 })).items.map((r) => r.id)).toEqual(employed.slice(0, 1));
      const hop = await g.neighbors("person:ann", { types: [type] });
      expect(hop.neighbors.map((n) => n.entity.id)).toEqual(["company:acme"]);
      expect((await g.findPath("person:ann", "company:acme", { types: [type] })).found).toBe(true);
      const pruned = await g.maintenance.prune({ older_than: new Date(), relation_types: [type] });
      expect(pruned.relation_ids).toEqual(employed);
    }
    expect((await g.relations.list({ type: "KNOWS" })).items.map((r) => r.type)).toEqual(["KNOWS"]);
  });

  it("uses the stored schema in strict mode", async () => {
    const first = open({ schema: SCHEMA });
    await first.entities.create("Bob", "Employee", { properties: { email: "b@x" } });
    const g = new SelfGraph(first.store, { namespace: first.namespace, schema_mode: "strict" });
    await g.initialize();
    expect(g.schema!.entities.map((t) => t.name)).toEqual(["Employee", "Customer", "Lead"]);
    await expect(g.entities.create("Zed", "Customer")).rejects.toMatchObject({
      code: "schema_violation",
      message: "entity customer:zed is missing required property 'email'",
    });
    await expect(
      new SelfGraph(first.store, { namespace: uniqueNs("bare"), schema_mode: "strict" }).entities.list(),
    ).rejects.toMatchObject({ code: "schema_required", message: "schema_mode 'strict' needs a schema" });
  });
});

it("lists under --schema-mode strict with the namespace's stored schema", async () => {
  const flags = ["--store", "kuzu", "--uri", tempKuzu("sg-evolve-cli-"), "--namespace", "evolve"];
  const out: string[] = [];
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown, ...rest: unknown[]) => {
    out.push(String(chunk));
    (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
    return true;
  });
  try {
    const create = ["entity", "create", "--name", "Dee", "--type", "Lead"];
    expect(await main([...flags, "--schema", JSON.stringify(SCHEMA), ...create])).toBe(0);
    out.length = 0;
    expect(await main([...flags, "--schema-mode", "strict", "entity", "list"])).toBe(0);
    expect(JSON.parse(out.join("")).items[0].id).toBe("lead:dee");
  } finally {
    write.mockRestore();
  }
});
