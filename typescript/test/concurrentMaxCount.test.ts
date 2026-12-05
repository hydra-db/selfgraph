import { expect, it } from "vitest";
import type { Schema } from "../src/index.js";
import { ConflictError, ValidationError } from "../src/index.js";
import { countStoreWrites, forEachStore, freshGraphs } from "./helpers.js";

const TO_CAP: Schema = {
  entities: [{ name: "Person" }, { name: "Company" }],
  relations: [{ type: "WORKS_AT", to: { types: ["Company"], max_count: 1 } }],
};
const FROM_CAP: Schema = {
  entities: [{ name: "Person" }, { name: "Company" }],
  relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }],
};
const BOTH_CAP: Schema = {
  entities: [{ name: "Person" }, { name: "Company" }],
  relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 }, to: { max_count: 1 } }],
};

const PEOPLE = Array.from({ length: 4 }, (_, i) => `person:p${i}`);

await forEachStore("concurrent max_count", (spec) => {
  const fresh = freshGraphs(spec, "maxcount");

  const seed = async (schema: Schema, options = {}) => {
    const g = fresh({ schema, contradiction: "supersede", ...options });
    await g.insert.facts({
      entities: [
        { type: "Company", name: "Acme", id: "company:acme" },
        ...PEOPLE.map((id, i) => ({ type: "Person", name: `P${i}`, id })),
      ],
    });
    return g;
  };

  const currentInto = async (g: Awaited<ReturnType<typeof seed>>, target: string) =>
    (await g.relations.list()).items.filter((r) => r.to_entity === target).map((r) => r.id);
  const currentFrom = async (g: Awaited<ReturnType<typeof seed>>, source: string) =>
    (await g.relations.list()).items.filter((r) => r.from_entity === source).map((r) => r.id);

  it.runIf(spec.transactional)("holds the to-side cap under concurrent supersede creates", async () => {
    const g = await seed(TO_CAP);
    await Promise.allSettled(
      PEOPLE.map((p, i) => g.relations.create(p, "WORKS_AT", "company:acme", { id: `relation:${i}` })),
    );
    expect(await currentInto(g, "company:acme")).toHaveLength(1);
  });

  it.runIf(spec.transactional)("rejects the to-side surplus under concurrent strict creates", async () => {
    const g = await seed(TO_CAP, { contradiction: "warn", schema_mode: "strict" });
    const results = await Promise.allSettled(
      PEOPLE.map((p, i) => g.relations.create(p, "WORKS_AT", "company:acme", { id: `relation:${i}` })),
    );
    const ok = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(await currentInto(g, "company:acme")).toHaveLength(1);
    expect(ok).toHaveLength(1);
    expect(rejected.length).toBeGreaterThan(0);
    for (const r of rejected) expect((r as PromiseRejectedResult).reason).toBeInstanceOf(ValidationError);
  });

  it.runIf(spec.transactional)("holds the to-side cap under concurrent insert.facts", async () => {
    const g = await seed(TO_CAP);
    await Promise.allSettled(
      PEOPLE.map((p) =>
        g.insert.facts({ relations: [{ from_entity: p, type: "WORKS_AT", to_entity: "company:acme" }] }),
      ),
    );
    expect(await currentInto(g, "company:acme")).toHaveLength(1);
  });

  it.runIf(spec.transactional)("holds the from-side cap under concurrent supersede creates", async () => {
    const g = await seed(FROM_CAP);
    const companies = Array.from({ length: 4 }, (_, i) => `company:c${i}`);
    await g.insert.facts({ entities: companies.map((id, i) => ({ type: "Company", name: `C${i}`, id })) });
    await Promise.allSettled(
      companies.map((c, i) => g.relations.create("person:p0", "WORKS_AT", c, { id: `relation:${i}` })),
    );
    expect(await currentFrom(g, "person:p0")).toHaveLength(1);
  });

  it.runIf(spec.transactional)("holds both caps under concurrent supersede creates", async () => {
    const g = await seed(BOTH_CAP);
    await Promise.allSettled(
      PEOPLE.map((p, i) => g.relations.create(p, "WORKS_AT", "company:acme", { id: `relation:${i}` })),
    );
    expect(await currentInto(g, "company:acme")).toHaveLength(1);
  });
  const employedAtAcme = async () => {
    const g = await seed(FROM_CAP);
    await g.insert.facts({ entities: [{ type: "Company", name: "Globex", id: "company:globex" }] });
    await g.relations.create(PEOPLE[0]!, "WORKS_AT", "company:acme", { event_time: "2024-01-01T00:00:00+00:00" });
    return g;
  };
  const moveToGlobex = async (g: Awaited<ReturnType<typeof seed>>, via: string) => {
    const event_time = "2025-01-01T00:00:00+00:00";
    if (via === "update")
      await g.insert.facts({
        relations: [
          {
            from_entity: PEOPLE[0]!,
            type: "WORKS_AT",
            to_entity: "company:acme",
            properties: { role: "lead" },
            event_time: "2024-01-01T00:00:00+00:00",
          },
        ],
      });
    else if (via === "create") await g.relations.create(PEOPLE[0]!, "WORKS_AT", "company:globex", { event_time });
    else
      await g.insert.facts({
        relations: [{ from_entity: PEOPLE[0]!, type: "WORKS_AT", to_entity: "company:globex", event_time }],
      });
  };
  const employers = async (g: Awaited<ReturnType<typeof seed>>) =>
    (await g.relations.list()).items.map((r) => [r.from_entity, r.to_entity, r.properties]);

  it.runIf(!spec.transactional)(
    "never leaves two current relations after a relation write cut off at any write, and a retry completes it",
    async () => {
      for (const via of ["insert", "create", "update"]) {
        const clean = await employedAtAcme();
        const writes = await countStoreWrites(clean, null, () => moveToGlobex(clean, via));
        const whole = await employers(clean);
        expect(whole).toEqual(
          via === "update" ? [[PEOPLE[0], "company:acme", { role: "lead" }]] : [[PEOPLE[0], "company:globex", {}]],
        );
        for (let cut = 0; cut < writes.length; cut++) {
          const g = await employedAtAcme();
          await countStoreWrites(g, cut, async () => {
            await expect(moveToGlobex(g, via)).rejects.toThrow("connection lost");
          });
          const held = (await currentFrom(g, PEOPLE[0]!)).length;
          const where = `${via} cut at write ${cut}: ${writes[cut]}`;
          if (via === "update") expect(held, where).toBe(1);
          else expect(held, where).toBeLessThanOrEqual(1);
          await moveToGlobex(g, via).catch((err: unknown) => {
            if (!(err instanceof ConflictError)) throw err;
          });
          expect(await employers(g), where).toEqual(whole);
        }
      }
    },
  );
});
