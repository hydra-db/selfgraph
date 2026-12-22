import { expect, it } from "vitest";

import { type EntityMatch, type SelfGraph, type SelfGraphOptions, ValidationError } from "../src/index.js";
import { findEntities } from "../src/resolution.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const PEOPLE: Array<[string, string, string[]]> = [
  ["Ann Lee", "Person", ["Ann", "Annie"]],
  ["Ann", "Person", []],
  ["Ann", "Company", []],
  ["Jonathan Smithers", "Person", []],
  ["Project 12", "Project", []],
];

const found = (matches: EntityMatch[]) => matches.map((m) => [m.entity.id, m.score, m.matched]);

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "find");
  const graph = async (options: SelfGraphOptions = {}): Promise<SelfGraph> => {
    const g = open(options);
    for (const [name, type, aliases] of PEOPLE) await g.entities.create(name, type, { aliases });
    return g;
  };

  it("scans for the same matches on a store without a key table", async () => {
    const g = await graph();
    const store = Object.assign(Object.create(g.store), { entitiesMatching: undefined });
    const scanned = await findEntities(store, g.namespace, "ann", { type: null, fuzzy: false, limit: 10 });
    expect(found(scanned)).toEqual(found(await g.entities.find("ann")));
  });

  it("finds names insert merges and accent-free spellings", async () => {
    const g = open();
    await g.insert.facts({
      entities: [
        { type: "Company", name: "Acme Inc" },
        { type: "Person", name: "José Müller" },
      ],
    });
    await g.entities.create("Zoe Muller", "Person", { aliases: ["Chloé"] });
    for (const [name, options] of [
      ["Acme Incorporated", { type: "Company" }],
      ["Acme Incorporated", { type: "Company", fuzzy: true }],
      ["Acme, Inc.", {}],
      ["Acme", {}],
    ] as const) {
      expect(found(await g.entities.find(name, options))).toEqual([["company:acme", 1, "name"]]);
    }
    expect(found(await g.entities.find("josé müller"))).toEqual([["person:josé-müller", 1, "name"]]);
    expect(found(await g.entities.find("Jose Muller"))).toEqual([["person:josé-müller", 0.95, "name"]]);
    expect(found(await g.entities.find("Jose Muller", { fuzzy: true }))[0]).toEqual([
      "person:josé-müller",
      0.95,
      "name",
    ]);
    expect(found(await g.entities.find("Zöe Müller"))).toEqual([["person:zoe-muller", 0.95, "name"]]);
    expect(found(await g.entities.find("chloe"))).toEqual([["person:zoe-muller", 0.95, "alias"]]);
    const store = Object.assign(Object.create(g.store), { entitiesMatching: undefined });
    for (const name of ["Acme", "Jose Muller", "chloe"]) {
      const scanned = await findEntities(store, g.namespace, name, { type: null, fuzzy: false, limit: 10 });
      expect(found(scanned)).toEqual(found(await g.entities.find(name)));
    }
  });

  it("validates its arguments", async () => {
    const g = await graph();
    for (const [call, message] of [
      [() => g.entities.find(" "), "name cannot be empty"],
      [() => g.entities.find(5 as never), "name must be a string, got number"],
      [() => g.entities.find("ann", { limit: 0 }), "limit must be >= 1, got 0"],
      [() => g.entities.find("ann", { fuzzy: "yes" as never }), "fuzzy must be a boolean, got str"],
      [() => g.entities.find("ann", { type: 5 as never }), "type filter must be a string or null"],
      [() => g.entities.find("ann", { depth: 1 } as never), "unknown option 'depth' for entities.find"],
      [() => g.entities.find(), "pass a name or external_id"],
      [() => g.entities.find("ann", { external_id: { crm: "42" } }), "pass a name or external_id, not both"],
      [() => g.entities.find(null, { external_id: {} }), "external_id must hold one {system: id} pair, got 0"],
      [() => g.entities.find(null, { external_id: { a: "1", b: "2" } }), "must hold one {system: id} pair, got 2"],
      [() => g.entities.find(null, { external_id: { crm: " " } }), "external_id values cannot be empty or whitespace"],
      [() => g.entities.find(null, { external_id: { crm: "42" }, fuzzy: true }), "fuzzy works only with a name"],
    ] as const) {
      await expect(call()).rejects.toThrow(ValidationError);
      await expect(call()).rejects.toThrow(message);
    }
  });
}

await forEachStore("entities.find", suite);
