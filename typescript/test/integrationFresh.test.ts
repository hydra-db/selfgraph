import { expect, it, vi } from "vitest";
import type { Relation } from "../src/index.js";
import { ConflictError, ids, NotFoundError, type SelfGraph, StoreError, ValidationError } from "../src/index.js";
import { L_EVIDENCE, L_MERGE } from "../src/labels.js";
import { MAX_WRITE_BYTES } from "../src/stores/hydradb.js";
import {
  ANN_AT_ACME,
  asRead,
  forEachStore,
  freshGraphs,
  interruptWrite,
  overlapReads,
  type StoreSpec,
} from "./helpers.js";
import { concurrentWrite, dropEdgeKeys, edgeIdsAndKeys, FACTS, NOTE_WORDS, revisions } from "./integration.js";

function suite(spec: StoreSpec) {
  const keyless = spec.name === "hydradb" || spec.name === "sqlite";
  const fresh = freshGraphs(spec, "fresh");

  it("rejects a blank external id value so unrelated entities never merge", async () => {
    const g = fresh();
    const ann = await g.entities.create("Ann Lee", "Person");
    for (const bad of [{ crm: "" }, { crm: "  " }]) {
      for (const call of [
        () => g.entities.create("Bob Stone", "Person", { external_ids: bad }),
        () => g.entities.update(ann.id, { external_ids: bad }),
        () => g.insert.facts({ entities: [{ name: "Bob Stone", type: "Person", external_ids: bad }] }),
      ]) {
        await expect(call()).rejects.toMatchObject({
          message: "external_ids values cannot be empty or whitespace",
          code: "invalid_argument",
          field: "external_ids",
        });
      }
    }
    const stored = (await g.entities.list()).items.map((e) => [e.id, e.aliases, e.external_ids]);
    expect(stored).toEqual([[ann.id, [], {}]]);
    expect((await g.entities.merges(ann.id)).items).toEqual([]);
  });

  it("undated preference restatement keeps strength and event_time", async () => {
    const g = fresh();
    await g.insert.facts({
      entities: [
        { type: "Person", name: "Soham" },
        { type: "Company", name: "HydraDB" },
        { type: "Company", name: "Neo4j" },
      ],
    });
    await g.insert.facts(
      {
        preferences: [
          {
            subject_entity: "person:soham",
            key: "database",
            value_entity: "company:hydradb",
            strength: 0.9,
            about_entity: "company:neo4j",
            event_time: "2020-01-01T00:00:00+00:00",
          },
        ],
      },
      { source_id: "a" },
    );
    await g.insert.facts(
      {
        preferences: [
          {
            subject_entity: "person:soham",
            key: "database",
            value_entity: "company:hydradb",
          },
        ],
      },
      { source_id: "b" },
    );
    const [pref] = (await g.preferences.list()).items;
    expect([pref!.strength, pref!.about_entity, pref!.revision]).toEqual([0.9, "company:neo4j", 1]);
    expect(pref!.event_time).toEqual(new Date("2020-01-01T00:00:00+00:00"));
  });

  it.each(["stored", "batch", "generated"])(
    "rejects conflicting preference ids before writing (%s)",
    async (collision) => {
      const g = fresh();
      await g.entities.create("Ada", "Person");
      await g.entities.create("Bob", "Person");
      await g.entities.create("Tea", "Drink");
      await g.entities.create("Coffee", "Drink");
      const original = { id: "preference:fav", subject_entity: "person:ada", key: "drink", value_entity: "drink:tea" };
      const conflicting = {
        ...original,
        id: collision === "generated" ? undefined : original.id,
        subject_entity: "person:bob",
        value_entity: "drink:coffee",
      };
      if (collision === "generated")
        original.id = ids.preferenceId("person:bob", "preference", "drink", "drink:coffee");
      const stored = collision !== "batch";
      if (stored) await g.preferences.create("person:ada", "drink", "drink:tea", { id: original.id });

      await expect(
        g.insert.facts(
          {
            entities: [{ type: "Person", name: "Cy" }],
            relations: [{ from_entity: "person:cy", type: "KNOWS", to_entity: "person:ada" }],
            preferences: stored ? [conflicting] : [original, conflicting],
          },
          { source_id: "bad-import" },
        ),
      ).rejects.toThrow(/already exists with different subject\/stance\/key\/value/);

      expect(await g.entities.get("person:cy")).toBeNull();
      expect((await g.relations.list()).items).toEqual([]);
      expect(await g.store.matchNodes(g.namespace, "SourceVersion")).toEqual([]);
      const preference = await g.preferences.get(original.id);
      if (stored) expect([preference?.subject_entity, preference?.value_entity]).toEqual(["person:ada", "drink:tea"]);
      else expect(preference).toBeNull();
    },
  );

  it("still merges matching preference ids", async () => {
    const g = fresh();
    await g.entities.create("Ada", "Person");
    await g.entities.create("Tea", "Drink");
    const pref = { subject_entity: "person:ada", key: "drink", value_entity: "drink:tea" };
    await g.preferences.create("person:ada", "drink", "drink:tea", { id: "preference:stored", strength: 0.2 });
    const batch = [
      { ...pref, id: "preference:stored", strength: 0.9 },
      { ...pref, id: "preference:fresh", strength: 0.2 },
      { ...pref, id: "preference:fresh", strength: 0.9 },
    ];

    const result = await g.insert.facts({ preferences: batch }, { source_id: "restated" });

    expect(result.preferences.map((p) => p.id)).toEqual(["preference:stored", "preference:fresh"]);
    for (const [pid, versions] of [
      ["preference:stored", 2],
      ["preference:fresh", 1],
    ] as const) {
      const preference = await g.preferences.get(pid);
      expect([preference?.subject_entity, preference?.key, preference?.strength]).toEqual(["person:ada", "drink", 0.9]);
      expect(await g.preferences.versions(pid)).toHaveLength(versions);
    }
  });

  it.runIf(spec.name === "kuzu")("batches relation ID preflight reads", async () => {
    const g = fresh();
    await g.entities.create("Ada", "Person");
    const runner = g.store as unknown as {
      _run(query: string, params?: Record<string, unknown>): Promise<unknown>;
    };
    const execute = vi.spyOn(runner, "_run");
    try {
      const contacts = Array.from({ length: 257 }, (_, i) => i);
      const result = await g.insert.facts({
        entities: contacts.map((i) => ({ type: "Person", name: `Contact ${i}` })),
        relations: contacts.map((i) => ({
          from_entity: "person:ada",
          type: "KNOWS",
          to_entity: `person:contact-${i}`,
        })),
      });
      expect(result.relations).toHaveLength(257);
      expect(
        execute.mock.calls
          .filter(([query]) => query.includes("r.sid IN $ids"))
          .map(([, params]) => (Array.isArray(params?.ids) ? params.ids.length : 0)),
      ).toEqual([256, 1, 256, 1]);
      expect(
        execute.mock.calls.filter(([query]) => query.includes("r.sid = $sid") && query.includes("RETURN r.doc")),
      ).toEqual([]);
    } finally {
      execute.mockRestore();
    }
  });

  it("rejects a non-boolean include_invalidated or newest_first with the Python text", async () => {
    const g = fresh();
    await g.entities.create("X", "T", { id: "t:x" });
    await g.entities.create("Y", "T", { id: "t:y" });
    const rel = await g.relations.create("t:x", "KNOWS", "t:y");
    for (const [flag, kind] of [
      ["false", "string"],
      ["no", "string"],
      [0, "number"],
      [1, "number"],
    ] as const) {
      const listed = new ValidationError(`include_invalidated must be a boolean, got ${kind}`, {
        field: "include_invalidated",
      });
      await expect(g.relations.list({ include_invalidated: flag as never })).rejects.toThrow(listed);
      await expect(g.relations.list({ include_invalidated: flag as never })).rejects.toMatchObject({
        code: "invalid_argument",
        field: "include_invalidated",
      });
      const order = new ValidationError(`newest_first must be a boolean, got ${kind}`, { field: "newest_first" });
      await expect(g.relations.versions(rel.id, { newest_first: flag as never })).rejects.toThrow(order);
      await expect(g.preferences.versions("preference:missing", { newest_first: flag as never })).rejects.toThrow(
        order,
      );
    }
    expect((await g.relations.list({ include_invalidated: false })).items.map((r) => r.id)).toEqual([rel.id]);
  });

  it("reports a bad stance or status with the Python text, after the id check", async () => {
    const g = fresh();
    await g.entities.create("X", "T", { id: "t:x" });
    await g.entities.create("Y", "T", { id: "t:y" });
    const rel = await g.relations.create("t:x", "KNOWS", "t:y");
    const stance = new ValidationError("preference stance must be one of ['disinterest', 'preference'], got 'meh'");
    await expect(g.preferences.create("t:x", "likes", "t:y", { stance: "meh" as never })).rejects.toThrow(stance);
    await expect(g.preferences.list({ stance: "meh" as never })).rejects.toThrow(stance);
    const status = new ValidationError(
      "decision status must be one of ['active', 'completed', 'reversed'], got 'weird'",
    );
    await expect(g.decisions.create("T", { steps: [rel.id], status: "weird" as never })).rejects.toThrow(status);
    await expect(g.decisions.list({ status: "weird" as never })).rejects.toThrow(status);
    await g.decisions.create("D", { steps: [rel.id], id: "decision:d" });
    await expect(g.decisions.update("decision:d", { status: "weird" as never })).rejects.toThrow(status);
    await expect(g.decisions.update("decision:nope", { status: "weird" as never })).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  const dottedCapitalI = [
    ["İ\u0327", "Person"],
    ["Ada", "İ\u0327"],
  ];
  it.each(dottedCapitalI)("finds a dotted capital I and cedilla entity by its id: %s / %s", async (name, type) => {
    const g = fresh();
    const e = await g.entities.create(name, type);
    expect((await g.entities.get(e.id))!.id).toBe(e.id);
    expect((await g.entities.update(e.id, { properties: { k: 1 } })).properties).toEqual({ k: 1 });
    const rel = await g.relations.create(e.id, "KNOWS", e.id);
    expect([rel.from_entity, rel.to_entity]).toEqual([e.id, e.id]);
    expect((await g.insert.facts({ entities: [{ type, name }] })).entities.map((x) => x.id)).toEqual([e.id]);
    expect((await g.entities.delete(e.id)).deleted_entities).toBe(1);
    expect(await g.entities.get(e.id)).toBeNull();
  });

  it("canonicalizes explicit entity ids on every input path", async () => {
    const g = fresh();
    expect((await g.entities.create("X", "T", { id: "T:X" })).id).toBe("t:x");
    await expect(g.entities.create("X", "T", { id: "t:X" })).rejects.toThrow(ConflictError);
    expect((await g.entities.get("T:x"))!.id).toBe("t:x");
    expect((await g.entities.update("T:X", { properties: { k: 1 } })).properties).toEqual({ k: 1 });
    expect((await g.entities.evidence("T:X")).items).toEqual([]);
    expect((await g.entities.merges("T:X")).items).toEqual([]);
    await g.entities.create("Y", "T", { id: "t:y" });
    const rel = await g.relations.create("T:X", "KNOWS", "T:Y");
    expect([rel.from_entity, rel.to_entity]).toEqual(["t:x", "t:y"]);
    expect((await g.relations.list({ from_entity: "T:X" })).items.map((r) => r.id)).toEqual([rel.id]);
    const pref = await g.preferences.create("T:X", "likes", "T:Y", { about_entity: "T:Y" });
    expect([pref.subject_entity, pref.value_entity, pref.about_entity]).toEqual(["t:x", "t:y", "t:y"]);
    expect((await g.preferences.list("T:X")).items.map((p) => p.id)).toEqual([pref.id]);
    const dec = await g.decisions.create("Pick", {
      steps: [rel.id],
      actor_entity: "T:X",
      alternative_entities: ["T:Y"],
    });
    expect([dec.actor_entity, dec.alternative_entities]).toEqual(["t:x", ["t:y"]]);
    expect((await g.decisions.list({ actor_entity: "T:X" })).items.map((d) => d.id)).toEqual([dec.id]);
    const res = await g.insert.facts({
      entities: [{ id: "Person:Jane Doe", type: "Person", name: "Jane Doe" }],
      relations: [{ from_entity: "PERSON:Jane Doe", type: "KNOWS", to_entity: "T:X" }],
    });
    expect(res.entities.map((e) => e.id)).toEqual(["person:jane-doe"]);
    expect(res.relations.map((r) => [r.from_entity, r.to_entity])).toEqual([["person:jane-doe", "t:x"]]);
    expect((await g.entities.delete("T:X")).deleted_entities).toBe(1);
    expect(await g.entities.get("t:x")).toBeNull();
    const once = { subject_entity: "person:jane-doe", key: "database", value_entity: "database:hydradb" };
    const result = await g.insert.facts({
      entities: FACTS.entities,
      preferences: [once, { ...once, strength: 0.5 }, { ...once, strength: 0.7 }],
    });
    expect(result.preferences.map((p) => [p.id, p.strength])).toEqual([
      [ids.preferenceId("person:jane-doe", "preference", "database", "database:hydradb"), 0.7],
    ]);
  });

  it("reads back and reinserts a type with a digit before a letter", async () => {
    const g = fresh();
    await g.insert.facts({ entities: ["App", "Cluster"].map((name) => ({ type: "Thing", name })) });
    const rel = await g.relations.create("thing:app", "uses k8s", "thing:cluster");
    expect(rel.type).toBe("USES_K8_S");
    expect((await g.relations.list({ type: rel.type })).items.map((r) => r.id)).toEqual([rel.id]);
    const facts = { relations: [{ from_entity: "thing:app", type: "uses k8s", to_entity: "thing:cluster" }] };
    expect((await g.insert.facts(facts)).relations.map((r) => r.id)).toEqual([rel.id]);
  });

  it("updateMany reflects a later relation's settlement in the returned result", async () => {
    const g = fresh({
      schema: {
        entities: [{ name: "Person" }, { name: "Company" }],
        relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }],
      },
      contradiction: "supersede",
    });
    await g.insert.facts({
      entities: [
        { type: "Person", name: "Ann" },
        { type: "Company", name: "Acme" },
        { type: "Company", name: "Globex" },
      ],
    });
    const a = (
      await g.insert.facts(
        {
          relations: [
            {
              from_entity: "person:ann",
              type: "WORKS_AT",
              to_entity: "company:acme",
              event_time: "2024-01-01T00:00:00+00:00",
            },
          ],
        },
        { contradiction: "warn" },
      )
    ).relations[0]!;
    const b = (
      await g.insert.facts(
        {
          relations: [
            {
              from_entity: "person:ann",
              type: "WORKS_AT",
              to_entity: "company:globex",
              event_time: "2025-01-01T00:00:00+00:00",
            },
          ],
        },
        { contradiction: "warn" },
      )
    ).relations[0]!;
    await g.relations.certify(b.id, { by: "hr" });
    const updated = await g.relations.updateMany([
      { id: a.id, set_properties: { role: "x" } },
      { id: b.id, set_properties: { role: "y" } },
    ]);
    const retA = updated.find((r) => r.id === a.id)!;
    expect([retA.is_current, retA.invalidated_by]).toEqual([false, b.id]);
    expect(await g.relations.get(a.id)).toBeNull();
    expect((await g.relations.get(b.id))!.is_current).toBe(true);
  });

  it("updateMany checks a repeated id before a field and reports fields in order", async () => {
    const g = fresh();
    for (const [name, type] of [
      ["Order Ann", "Person"],
      ["Order Acme", "Company"],
      ["Order Globex", "Company"],
    ] as const) {
      await g.entities.create(name, type);
    }
    const one = await g.relations.create("person:order-ann", "WORKS_AT", "company:order-acme");
    const two = await g.relations.create("person:order-ann", "WORKS_AT", "company:order-globex");
    let repeated: ValidationError | undefined;
    try {
      await g.relations.updateMany([
        { id: one.id, set_properties: { x: 1 } },
        { id: one.id, event_time: "bad" },
      ]);
    } catch (caught) {
      repeated = caught as ValidationError;
    }
    expect(repeated).toBeInstanceOf(ValidationError);
    expect(repeated!.field).toBe("id");
    expect(repeated!.message).toContain("more than once");
    let badProps: ValidationError | undefined;
    try {
      await g.relations.updateMany([
        { id: one.id, set_properties: "bad" as never },
        { id: two.id, event_time: "bad" },
      ]);
    } catch (caught) {
      badProps = caught as ValidationError;
    }
    expect(badProps!.message).toContain("set_properties must be a mapping");
    expect((await g.relations.get(one.id))!.revision).toBe(1);
  });

  it.skipIf(keyless)("backfills the edge keys of older relations once on reopen", async () => {
    const g = fresh();
    for (const [name, type] of [
      ["Soham", "Person"],
      ["HydraDB", "Company"],
      ["Acme", "Company"],
    ] as const)
      await g.entities.create(name, type);
    const kept = await g.relations.create("person:soham", "WORKS_AT", "company:hydradb");
    const gone = await g.relations.create("person:soham", "WORKS_AT", "company:acme");
    const kuzu = spec.name === "kuzu";
    await dropEdgeKeys(g.store, kuzu);
    expect(await g.relations.get(kept.id)).toBeNull();
    const again = fresh({ namespace: g.namespace });
    await again.initialize();
    expect((await again.relations.get(kept.id))?.from_entity).toBe("person:soham");
    const updated = await again.relations.update(kept.id, { set_properties: { rank: "founder" } });
    expect(updated.properties.rank).toBe("founder");
    await again.relations.delete(gone.id);
    expect(await again.relations.get(gone.id)).toBeNull();
    const [edgeIds, keys] = await edgeIdsAndKeys(again.store, g.namespace, kuzu);
    expect(keys.has(kept.id)).toBe(true);
    expect(keys).toEqual(edgeIds);
    await dropEdgeKeys(again.store, kuzu, g.namespace, kept.id);
    const third = fresh({ namespace: g.namespace });
    await third.initialize();
    expect(await third.relations.get(kept.id)).toBeNull();
  });

  it("canonicalizes schema type names and aliases in any case before ids are derived", async () => {
    const schema = {
      entities: [{ name: "Person", aliases: ["Human"] }, { name: "Company" }],
      relations: [{ type: "WORKS_AT", aliases: ["employed by"] }],
    };
    const g = fresh({ schema });
    const res = await g.insert.facts({
      entities: [
        { type: "human", name: "Ann" },
        { type: "COMPANY", name: "Acme" },
      ],
      relations: [{ from_entity: "human:ann", type: "employed by", to_entity: "company:acme" }],
      decisions: [
        {
          title: "Join",
          actor_entity: "person:ann",
          steps: [ids.relationId("human:ann", "EMPLOYED_BY", "company:acme")],
        },
      ],
    });
    expect(res.entities.map((e) => [e.id, e.type])).toEqual([
      ["person:ann", "Person"],
      ["company:acme", "Company"],
    ]);
    expect(res.relations.map((r) => [r.id, r.type])).toEqual([
      [ids.relationId("person:ann", "WORKS_AT", "company:acme"), "WORKS_AT"],
    ]);
    expect(res.decisions[0]!.actor_entity).toBe("person:ann");
    expect(res.warnings).toEqual([]);
    expect((await g.entities.create("Bea", "Human")).id).toBe("person:bea");
    expect((await g.relations.create("person:bea", "employed by", "company:acme")).type).toBe("WORKS_AT");
    const byAlias = await g.relations.list({ type: "employed by" });
    expect(byAlias.items.map((r) => r.type)).toEqual(["WORKS_AT", "WORKS_AT"]);
    const iterated: string[] = [];
    for await (const r of g.relations.iterate({ type: "employed by" })) {
      iterated.push(r.type);
    }
    expect(iterated).toEqual(["WORKS_AT", "WORKS_AT"]);
  });

  it.runIf(!spec.transactional)("completes a relation left without a current version", async () => {
    const rows = [
      [{ set_properties: { role: "manager" } }, { role: "manager" }],
      [{ set_properties: { role: "eng" } }, { role: "eng" }],
      [{ set_properties: { team: "core" } }, { role: "eng", team: "core" }],
      [{ remove_properties: ["role"] }, {}],
    ] as const;
    for (const [changes, expected] of rows) {
      const g = fresh();
      await g.insert.facts({ entities: ANN_AT_ACME.entities });
      const rel = await g.relations.create("person:ann", "WORKS_AT", "company:acme", { properties: { role: "eng" } });
      await interruptWrite(g, () => g.relations.update(rel.id, { set_properties: { role: "cto" } }), {
        method: "createEdges",
      });
      expect(await g.relations.get(rel.id)).toBeNull();
      expect(await revisions(g.relations.versions(rel.id))).toEqual([[1, false]]);

      const updated = await g.relations.update(rel.id, { remove_properties: [], ...changes });

      expect([updated.revision, updated.is_current, updated.properties]).toEqual([2, true, expected]);
      expect(await g.relations.get(rel.id)).toEqual(asRead(updated));
      expect((await g.relations.versions(rel.id)).map((v) => [v.revision, v.is_current, v.properties])).toEqual([
        [2, true, expected],
        [1, false, { role: "eng" }],
      ]);
      expect((await g.relations.list({ from_entity: "person:ann" })).items.map((r) => r.id)).toEqual([rel.id]);
    }
  });

  it.runIf(!spec.transactional)("completes a preference left without a current version", async () => {
    const rows = [
      [{ strength: 0.9 }, 0.9],
      [{ strength: 0.5 }, 0.5],
      [{ clear: ["strength"] }, null],
    ] as const;
    for (const [changes, expected] of rows) {
      const g = fresh();
      await g.insert.facts({ entities: ANN_AT_ACME.entities });
      const pref = await g.preferences.create("person:ann", "employer", "company:acme", { strength: 0.5 });
      await interruptWrite(g, () => g.preferences.update(pref.id, { remove_properties: [], strength: 1 }));
      expect(await g.preferences.get(pref.id)).toBeNull();
      expect(await revisions(g.preferences.versions(pref.id))).toEqual([[1, false]]);

      const updated = await g.preferences.update(pref.id, { remove_properties: [], ...changes });

      expect([updated.revision, updated.is_current, updated.strength]).toEqual([2, true, expected]);
      expect(await g.preferences.get(pref.id)).toEqual(asRead(updated));
      expect((await g.preferences.versions(pref.id)).map((v) => [v.revision, v.is_current, v.strength])).toEqual([
        [2, true, expected],
        [1, false, 0.5],
      ]);
      expect((await g.preferences.list("person:ann")).items.map((p) => p.id)).toEqual([pref.id]);
    }
  });

  it.runIf(!spec.transactional)("completes a preference left without a current version on insert", async () => {
    const g = fresh();
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    const pref = await g.preferences.create("person:ann", "employer", "company:acme", {
      strength: 0.5,
      properties: { a: 1 },
    });
    await interruptWrite(g, () => g.preferences.update(pref.id, { strength: 1 }));
    const facts = { subject_entity: "person:ann", key: "employer", value_entity: "company:acme" };

    const [inserted] = (await g.insert.facts({ preferences: [{ ...facts, properties: { b: 2 } }] })).preferences;

    expect([inserted!.revision, inserted!.is_current, inserted!.strength]).toEqual([2, true, 0.5]);
    expect(await g.preferences.get(pref.id)).toEqual(asRead(inserted));
    expect((await g.preferences.versions(pref.id)).map((v) => [v.revision, v.is_current, v.properties])).toEqual([
      [2, true, { a: 1, b: 2 }],
      [1, false, { a: 1 }],
    ]);
  });

  it.runIf(!spec.transactional)("waits for a relation write still running in its transaction", async () => {
    for (const by of ["update", "insert", "recovery"] as const) {
      const g = fresh();
      await g.insert.facts({ entities: ANN_AT_ACME.entities });
      const rel = await g.relations.create("person:ann", "WORKS_AT", "company:acme", { properties: { role: "eng" } });
      const ends = { from_entity: rel.from_entity, type: rel.type, to_entity: rel.to_entity };
      if (by === "recovery") {
        await interruptWrite(g, () => g.relations.update(rel.id, { set_properties: { role: "lead" } }), {
          method: "createEdges",
        });
      }
      const write =
        by === "insert"
          ? () => g.insert.facts({ relations: [{ ...ends, properties: { role: "cto" } }] })
          : () => g.relations.update(rel.id, { set_properties: { role: "cto" } });
      await interruptWrite(g, write, {
        method: "createEdges",
        whileStuck: async () => {
          await expect(g.relations.update(rel.id, { set_properties: { team: "core" } })).rejects.toSatisfy(
            concurrentWrite,
          );
          await expect(g.insert.facts({ relations: [{ ...ends, properties: { team: "core" } }] })).rejects.toSatisfy(
            concurrentWrite,
          );
          expect(await revisions(g.relations.versions(rel.id))).toEqual([[1, false]]);
        },
      });

      const updated = await g.relations.update(rel.id, { set_properties: { team: "core" } });

      expect([updated.revision, updated.is_current, updated.properties]).toEqual([
        2,
        true,
        { role: "eng", team: "core" },
      ]);
      expect(await revisions(g.relations.versions(rel.id))).toEqual([
        [2, true],
        [1, false],
      ]);
    }
  });

  it.runIf(!spec.transactional)("waits for a preference write still running in its transaction", async () => {
    for (const by of ["update", "insert", "recovery"] as const) {
      const g = fresh();
      await g.insert.facts({ entities: ANN_AT_ACME.entities });
      const pref = await g.preferences.create("person:ann", "employer", "company:acme", { strength: 0.5 });
      const facts = { subject_entity: "person:ann", key: "employer", value_entity: "company:acme" };
      if (by === "recovery") await interruptWrite(g, () => g.preferences.update(pref.id, { strength: 0.7 }));
      const write =
        by === "insert"
          ? () => g.insert.facts({ preferences: [{ ...facts, strength: 1 }] })
          : () => g.preferences.update(pref.id, { strength: 1 });
      await interruptWrite(g, write, {
        whileStuck: async () => {
          await expect(g.preferences.update(pref.id, { strength: 0.9 })).rejects.toSatisfy(concurrentWrite);
          await expect(g.insert.facts({ preferences: [{ ...facts, strength: 0.9 }] })).rejects.toSatisfy(
            concurrentWrite,
          );
          expect(await revisions(g.preferences.versions(pref.id))).toEqual([[1, false]]);
        },
      });

      const updated = await g.preferences.update(pref.id, { strength: 0.9 });

      expect([updated.revision, updated.is_current, updated.strength]).toEqual([2, true, 0.9]);
      expect(await revisions(g.preferences.versions(pref.id))).toEqual([
        [2, true],
        [1, false],
      ]);
    }
  });

  it.runIf(!spec.transactional)("lets the first of two updates complete an interrupted relation", async () => {
    const g = fresh();
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    const rel = await g.relations.create("person:ann", "WORKS_AT", "company:acme", { properties: { role: "eng" } });
    await interruptWrite(g, () => g.relations.update(rel.id, { set_properties: { role: "cto" } }), {
      method: "createEdges",
    });
    const go: (() => void)[] = [];
    const original = g.store.lockNode.bind(g.store);
    const spy = vi.spyOn(g.store, "lockNode").mockImplementation(async (...args) => {
      if (go.length < 2) await new Promise<void>((resolve) => go.push(resolve));
      return original(...args);
    });
    try {
      const [first, second] = await g.store.transaction(async () => {
        const first = g.relations.update(rel.id, { set_properties: { team: "core" } });
        await vi.waitFor(() => expect(go).toHaveLength(1));
        const second = g.relations.update(rel.id, { set_properties: { level: 3 } });
        await vi.waitFor(() => expect(go).toHaveLength(2));
        go[0]!();
        const done = await first;
        go[1]!();
        return [done, await second] as const;
      });

      expect([first.revision, first.properties]).toEqual([2, { role: "eng", team: "core" }]);
      expect([second.revision, second.properties]).toEqual([3, { role: "eng", team: "core", level: 3 }]);
      expect(await revisions(g.relations.versions(rel.id))).toEqual([
        [3, true],
        [2, false],
        [1, false],
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it("unlinks what a decision clears or a deleted about_entity, and null keeps a field", async () => {
    const g = fresh();
    for (const [name, type] of [
      ["Ann", "Person"],
      ["Acme", "Company"],
      ["Beta", "Company"],
      ["X", "Team"],
      ["Y", "Team"],
      ["Soham", "Person"],
      ["HydraDB", "Company"],
      ["Graphs", "Topic"],
      ["A", "Person"],
      ["B", "Person"],
    ] as const) {
      await g.entities.create(name, type);
    }
    const rel = await g.relations.create("team:x", "SELECTED", "team:y");
    const dec = await g.decisions.create("Pick a vendor", {
      steps: [rel.id],
      actor_entity: "person:ann",
      outcome_entity: "company:acme",
      alternative_entities: ["company:beta"],
    });
    const out = await g.decisions.update(dec.id, {
      clear: ["actor_entity", "outcome_entity", "alternative_entities", "steps"],
    });
    expect([out.actor_entity, out.outcome_entity, out.alternative_entities, out.steps]).toEqual([null, null, [], []]);
    expect((await g.decisions.list({ actor_entity: "person:ann" })).items).toEqual([]);
    for (const id of ["person:ann", "company:acme", "company:beta", "team:x"]) {
      expect((await g.entities.delete(id)).deleted_decisions).toBe(0);
    }
    expect(await g.decisions.get(dec.id)).not.toBeNull();

    const pref = await g.preferences.create("person:soham", "database", "company:hydradb", {
      about_entity: "topic:graphs",
      strength: 0.4,
    });
    expect((await g.entities.delete("topic:graphs")).deleted_preference_versions).toBe(0);
    const current = (await g.preferences.get(pref.id))!;
    expect(current.about_entity).toBeNull();
    expect(current.revision).toBe(2);
    expect(current.strength).toBe(0.4);
    expect(await g.preferences.update(pref.id, { strength: null, properties: {} })).toMatchObject({
      strength: 0.4,
      revision: 2,
    });
    await expect(g.preferences.update(pref.id, { strength: null })).rejects.toThrow(/nothing to update/);
    const dated = await g.relations.create("person:a", "KNOWS", "person:b", { event_time: "2025-01-02T00:00:00Z" });
    const kept = await g.relations.update(dated.id, { event_time: null, set_properties: {} });
    expect(kept.event_time).toEqual(dated.event_time);
    expect(kept.revision).toBe(dated.revision);
    await expect(g.relations.update(dated.id, { event_time: null })).rejects.toThrow(/nothing to update/);
  });

  it("drops sentence openers without an LLM and keeps the name after them", async () => {
    const cases: [string, string[]][] = [
      ["However, Bob Stone left Globex.", ["thing:bob-stone", "thing:globex"]],
      ["In March, Alice Brown joined Acme.", ["thing:alice-brown", "thing:acme"]],
      ["After lunch, Dan Lee called Initech.", ["thing:dan-lee", "thing:initech"]],
      ["Yesterday Evan Hall visited Berlin.", ["thing:evan-hall", "thing:berlin"]],
      ["When Ivy Patel arrived, Jon Sato left.", ["thing:ivy-patel", "thing:jon-sato"]],
      ["Today, Grace Chen works at Hooli.", ["thing:grace-chen", "thing:hooli"]],
      ["Monday: Kim Novak met Leo Silva.", ["thing:kim-novak", "thing:leo-silva"]],
      ["Then June Carter joined NOW. In 2008 Obama won.", ["thing:june-carter", "thing:now", "thing:obama"]],
    ];
    for (const [text, ids] of cases) {
      const res = await fresh().insert.text(text);
      expect(
        res.entities.map((e) => e.id),
        text,
      ).toEqual(ids);
    }
    const res = await fresh().insert.text("Then Grace Chen used Postgres.");
    expect(res.relations.map((r) => r.from_entity)).toEqual(["thing:grace-chen"]);
  });

  const passages = (context: string): string[] => context.split("\n").filter((line) => line.startsWith("SOURCE | "));

  it("ranks a passage by the plural form of a query word", async () => {
    const g = fresh();
    await g.insert.text("Ann reads one novel.", { source_id: "a" });
    await g.insert.text("Ann reads one poem.", { source_id: "b" });
    const passages = (await g.retrieve("Ann poems")).context.split("\n").filter((l) => l.startsWith("SOURCE | "));
    expect(passages[0]).toBe("SOURCE | Ann reads one poem.");
  });

  it("puts the relations of the best seed first whatever the write order", async () => {
    const g = fresh();
    await g.insert.facts({
      entities: [
        { type: "Person", name: "Wei Lee 123" },
        { type: "City", name: "Oslo" },
      ],
    });
    await g.relations.create("person:wei-lee-123", "LIVES_IN", "city:oslo");
    const residents = Array.from({ length: 5 }, (_, i) => ({ type: "Person", name: `Resident ${i}` }));
    await g.insert.facts({ entities: [{ type: "City", name: "City 123" }, ...residents] });
    for (let i = 0; i < 5; i++) await g.relations.create(`person:resident-${i}`, "LIVES_IN", "city:city-123");
    for (const strategy of ["bfs", "dfs"] as const) {
      for (const budget of [3000, 30]) {
        const found = await g.retrieve("where does Wei Lee 123 live", { strategy, budget_tokens: budget });
        expect(found.seeds.map((s) => s.id)).toEqual(["person:wei-lee-123", "city:city-123"]);
        expect(found.context.split("\n")[0]).toBe("GRAPH [unsourced] | Wei Lee 123 -[LIVES_IN]-> Oslo");
      }
    }
  });

  it("keeps the relation the question names on a hub", async () => {
    const g = fresh();
    const atlas = { id: "project:atlas", type: "Project", name: "Atlas" };
    await g.insert.facts({
      entities: [
        atlas,
        { id: "tool:npm", type: "Tool", name: "npm" },
        { id: "person:carol", type: "Person", name: "Carol" },
      ],
      relations: [
        { from_entity: "project:atlas", type: "USES", to_entity: "tool:npm" },
        { from_entity: "person:carol", type: "ON_CALL_FOR", to_entity: "project:atlas" },
      ],
    });
    const features = Array.from({ length: 250 }, (_, i) => ({
      id: `feature:f${i}`,
      type: "Feature",
      name: `Feature ${i}`,
    }));
    const has = features.map((f) => ({ from_entity: "project:atlas", type: "HAS_FEATURE", to_entity: f.id }));
    await g.insert.facts({ entities: [atlas, ...features], relations: has });
    const asked = [
      ["Which package manager does Atlas use?", "Atlas -[USES]-> npm"],
      ["Who is on call for Atlas?", "Carol -[ON_CALL_FOR]-> Atlas"],
    ];
    for (const strategy of ["bfs", "dfs"] as const) {
      for (const [question, answer] of asked) {
        for (const limits of [{}, { max_nodes: 1000 }]) {
          const found = await g.retrieve(question, { strategy, ...limits });
          expect(found.context.split("\n")[0]).toContain(answer);
        }
      }
    }
  });

  for (const strategy of ["bfs", "dfs", "ppr"] as const) {
    it(`counts self relations once toward hub threshold: ${strategy}`, async () => {
      for (const loops of [24, 48]) {
        const g = fresh();
        await g.insert.facts({
          entities: ["Ada", "Middle", "Bob"].map((name) => ({ type: "Thing", name })),
          relations: [
            { id: "relation:am", from_entity: "thing:ada", type: "LINKS", to_entity: "thing:middle" },
            { id: "relation:mb", from_entity: "thing:middle", type: "LINKS", to_entity: "thing:bob" },
            ...Array.from({ length: loops }, (_, i) => ({
              id: `relation:self${i}`,
              from_entity: "thing:middle",
              type: "SELF",
              to_entity: "thing:middle",
            })),
          ],
        });
        expect((await g.relations.list()).items.length).toBe(loops + 2);
        const isHub = loops + 2 >= 50;
        const result = await g.retrieve("Ada", { k: 1, depth: 3, skip_hubs: true, strategy });
        expect(result.hubs).toEqual(isHub ? ["thing:middle"] : []);
        expect(result.subgraph.entities.map((e) => e.id).sort()).toEqual(
          isHub ? ["thing:ada", "thing:middle"] : ["thing:ada", "thing:bob", "thing:middle"],
        );
        expect(result.context.includes("(via hub)")).toBe(isHub);
        const report = await g.checkAnswerable("Ada Bob");
        expect(report.connected).toBe(true);
        expect(report.verdict).toBe(isHub ? "uncertain" : "answerable");
        expect(report.hub_only).toEqual(isHub ? [["ada", "bob"]] : []);
      }
    });
  }

  const noteGraph = async (eventTimes: Record<string, string> = {}): Promise<SelfGraph> => {
    const g = fresh();
    for (const [i, word] of NOTE_WORDS.entries()) {
      const event_time = eventTimes[word];
      await g.insert.text(`Ann collects ${word} items.`, { source_id: `note-${i}`, ...(event_time && { event_time }) });
    }
    return g;
  };

  it.each(["bfs", "dfs", "ppr"] as const)("ranks every source before keeping passages with %s", async (strategy) => {
    const g = await noteGraph();
    for (const word of NOTE_WORDS) {
      const found = passages((await g.retrieve(`Ann ${word}`, { strategy })).context);
      expect(found[0]).toBe(`SOURCE | Ann collects ${word} items.`);
    }
  });

  it("ranks only current sources among all of them", async () => {
    const g = await noteGraph({ ember: "2031-01-01T00:00:00Z", pepper: "2031-01-01T00:00:00Z" });
    await g.insert.text("Ann collects cypress items.", { source_id: "note-3", replace_source: true });
    for (const word of [...NOTE_WORDS, "cypress"]) {
      const { context } = await g.retrieve(`Ann ${word}`, { as_of: new Date(Date.UTC(2029, 0, 1)) });
      const gone = ["falcon", "ember", "pepper"].includes(word);
      expect(context.includes(`collects ${word} items`)).toBe(!gone);
      if (!gone) expect(passages(context)[0]).toBe(`SOURCE | Ann collects ${word} items.`);
    }
  });

  it.each(["depth", "k", "max_nodes", "budget_tokens"] as const)(
    "uses the retrieval default when %s is explicitly undefined",
    async (option) => {
      const g = fresh();
      const root = await g.entities.create("Ada", "Person");
      const neighbor = await g.entities.create("Bob", "Person");
      await g.insert.facts({
        entities: Array.from({ length: 21 }, (_, i) => ({ type: "Person", name: `Ada Contact ${i}` })),
      });
      const notes = "word ".repeat(3500);
      await g.relations.create(root.id, "KNOWS", neighbor.id, { properties: { notes } });

      const expected = await g.retrieve("Ada");
      expect(expected.seeds).toHaveLength(20);
      expect(expected.subgraph.relations).toHaveLength(1);
      expect(expected.context).not.toContain(notes);
      expect(await g.retrieve("Ada", { [option]: undefined })).toEqual(expected);
      await expect(g.retrieve("Ada", { [option]: null })).rejects.toThrow(ValidationError);
    },
  );

  for (const kind of ["entities", "relations", "preferences", "decisions"] as const) {
    it(`iterates ${kind} past deletes between pages`, async () => {
      const g = fresh();
      const letters = [..."abcdefg"];
      await g.insert.facts({
        entities: [...letters.map((c) => ({ type: "T", name: c.toUpperCase() })), { type: "Hub", name: "Hub" }],
      });
      for (const c of letters) {
        if (kind === "relations") await g.relations.create("hub:hub", "LINKS", `t:${c}`);
        if (kind === "preferences") await g.preferences.create("hub:hub", `k${c}`, `t:${c}`);
        if (kind === "decisions") await g.decisions.create(`Decide ${c}`);
      }
      const resource = g[kind] as unknown as {
        iterate(options: { limit: number }): AsyncGenerator<{ id: string }>;
        delete(id: string): Promise<unknown>;
        list(): Promise<{ items: Array<{ id: string }> }>;
      };
      const seen: string[] = [];
      for await (const item of resource.iterate({ limit: 2 })) {
        seen.push(item.id);
        if (kind !== "entities" || item.id.startsWith("t:")) await resource.delete(item.id);
      }
      expect(new Set(seen).size).toBe(seen.length);
      expect(seen).toHaveLength(kind === "entities" ? 8 : 7);
      expect((await resource.list()).items.map((i) => i.id)).toEqual(kind === "entities" ? ["hub:hub"] : []);
    });
  }

  it.runIf(spec.name === "hydradb")(
    "rejects an update over HydraDB's message limit before retiring the current version",
    async () => {
      const g = fresh();
      const blob = "x".repeat(MAX_WRITE_BYTES + 1);
      await g.entities.create("Ann", "Person");
      await g.entities.create("Beta", "Company");
      const rel = await g.relations.create("person:ann", "WORKS_AT", "company:beta");
      await expect(g.relations.update(rel.id, { set_properties: { blob } })).rejects.toThrow(/Bolt message/);
      expect(await g.relations.get(rel.id)).toMatchObject({ revision: 1, properties: {} });
      const pref = await g.preferences.create("person:ann", "employer", "company:beta");
      await expect(g.preferences.update(pref.id, { properties: { blob } })).rejects.toThrow(/Bolt message/);
      expect(await g.preferences.get(pref.id)).toMatchObject({ revision: 1, properties: {} });
    },
  );

  it.runIf(spec.name === "hydradb")(
    "rejects an update whose edge row is over HydraDB's message limit before retiring the current version",
    async () => {
      const g = fresh();
      await g.entities.create("Ann", "Person");
      await g.entities.create("Beta", "Company");
      const rel = await g.relations.create("person:ann", `LINKS_${"X".repeat(20_000)}`, "company:beta");
      const blob = "x".repeat(MAX_WRITE_BYTES - 10_000);
      await expect(g.relations.update(rel.id, { set_properties: { blob } })).rejects.toThrow(/Bolt message/);
      expect(await g.relations.get(rel.id)).toMatchObject({ revision: 1, properties: {} });
    },
  );

  it.runIf(spec.name === "hydradb")("writes every entity of an insert larger than one HydraDB message", async () => {
    const g = fresh();
    const size = Math.floor(MAX_WRITE_BYTES / 2) + 100_000;
    const blob = "x".repeat(size);
    await g.insert.facts({ entities: [0, 1].map((i) => ({ type: "Doc", name: `Doc ${i}`, properties: { blob } })) });
    const docs = (await g.entities.list()).items.map((e) => [e.name, String(e.properties.blob).length]);
    expect(docs).toEqual([
      ["Doc 0", size],
      ["Doc 1", size],
    ]);
  });

  it.runIf(!spec.transactional)(
    "an entity update reads its merge records with the entity where the store overlaps reads",
    async () => {
      const g = fresh();
      await g.entities.create("Acme", "Company");
      await g.entities.create("Acme Widgets", "Company");
      await g.entities.merge("company:acme", "company:acme-widgets");
      const reads = overlapReads(g.store, "matchNodes");
      const updated = await g.entities.update("company:acme", { aliases: ["Acme Widgets"], properties: { hq: "SF" } });
      expect(reads.peak).toBe(2);
      expect(reads.calls.map(([, args]) => args[1])).toEqual(["Entity", L_MERGE]);
      expect([updated.aliases, updated.properties]).toEqual([["Acme Widgets"], { hq: "SF" }]);
      const [merge] = (await g.entities.merges("company:acme")).items;
      await g.entities.unmerge(merge!.id);
      expect((await g.entities.get("company:acme"))!.aliases).toEqual(["Acme Widgets"]);
    },
  );

  it.runIf(!spec.transactional)(
    "a missing entity still raises not found when the merge read beside it fails",
    async () => {
      const g = fresh();
      await g.entities.create("Ann", "Person");
      const target = g.store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const match = target.matchNodes!.bind(g.store);
      target.matchNodes = async (...args: unknown[]) => {
        if (args[1] === L_MERGE) throw new StoreError("merge read failed");
        return match(...args);
      };
      const reads = overlapReads(g.store, "matchNodes");
      await expect(g.entities.update("person:anne", { name: "Anne" })).rejects.toThrow(NotFoundError);
      expect(reads.calls.map(([name, args]) => [name, args[1]])).toContainEqual(["matchNodes", L_MERGE]);
      await expect(g.entities.update("person:ann", { name: "Anna" })).rejects.toThrow("merge read failed");
      expect((await g.entities.get("person:ann"))!.name).toBe("Ann");
    },
  );

  it.runIf(!spec.transactional)(
    "a relation update plans its evidence with the relation read where the store overlaps reads",
    async () => {
      const g = fresh();
      await g.entities.create("Ann", "Person");
      await g.entities.create("Acme", "Company");
      const rel = await g.relations.create("person:ann", "WORKS_AT", "company:acme", {
        evidence: [{ source_id: "s0" }],
      });
      const reads = overlapReads(g.store, "matchNodes", "edgeVersions", "listEdgeVersions");
      const updated = await g.relations.update(rel.id, {
        set_properties: { role: "cto" },
        evidence: [{ source_id: "s1", quote: "CTO" }],
      });
      expect(reads.peak).toBe(2);
      expect([updated.revision, updated.properties, updated.source_count]).toEqual([2, { role: "cto" }, 2]);
      const cited = (await g.relations.evidence(rel.id)).items.map((e) => [e.source_id, e.quote]).sort();
      expect(cited).toEqual([
        ["s0", null],
        ["s1", "CTO"],
      ]);
    },
  );

  it.runIf(!spec.transactional)(
    "a missing relation still raises not found when the evidence read beside it fails",
    async () => {
      const g = fresh();
      await g.entities.create("Ann", "Person");
      await g.entities.create("Acme", "Company");
      const rel = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
      const target = g.store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const match = target.matchNodes!.bind(g.store);
      target.matchNodes = async (...args: unknown[]) => {
        if (args[1] === L_EVIDENCE) throw new StoreError("evidence read failed");
        return match(...args);
      };
      const reads = overlapReads(g.store, "matchNodes");
      await expect(g.relations.update("relation:nope", { evidence: [{ source_id: "s1" }] })).rejects.toThrow(
        NotFoundError,
      );
      expect(reads.calls.map(([name, args]) => [name, args[1]])).toContainEqual(["matchNodes", L_EVIDENCE]);
      await expect(
        g.relations.update(rel.id, { set_properties: { role: "cto" }, evidence: [{ source_id: "s1" }] }),
      ).rejects.toThrow("evidence read failed");
      expect((await g.relations.get(rel.id))!.revision).toBe(1);
    },
  );

  it.runIf(!spec.transactional)(
    "a settled batch update reads its relations back together where the store overlaps reads",
    async () => {
      const g = fresh({
        schema: {
          entities: [{ name: "Person" }, { name: "Company" }],
          relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }],
        },
        contradiction: "supersede",
      });
      await g.insert.facts({
        entities: [
          { type: "Person", name: "Ann" },
          { type: "Company", name: "Acme" },
          { type: "Company", name: "Globex" },
        ],
      });
      const inserted: Relation[] = [];
      for (const [company, year] of [
        ["acme", 2024],
        ["globex", 2025],
      ] as const) {
        const relation = {
          from_entity: "person:ann",
          type: "WORKS_AT",
          to_entity: `company:${company}`,
          event_time: `${year}-01-01T00:00:00+00:00`,
        };
        inserted.push((await g.insert.facts({ relations: [relation] }, { contradiction: "warn" })).relations[0]!);
      }
      const [acme, globex] = inserted;
      await g.relations.certify(globex!.id, { by: "hr" });
      const reads = overlapReads(g.store, "listEdgeVersions");
      const updated = await g.relations.updateMany([
        { id: acme!.id, set_properties: { role: "x" } },
        { id: globex!.id, set_properties: { role: "y" } },
      ]);
      expect(reads.peak).toBe(2);
      expect(updated.map((r) => [r.id, r.is_current, r.invalidated_by, r.properties])).toEqual([
        [acme!.id, false, globex!.id, { role: "x" }],
        [globex!.id, true, null, { role: "y" }],
      ]);
    },
  );
}

await forEachStore("store with fresh graphs", suite);
