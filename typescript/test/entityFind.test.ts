import { expect, it } from "vitest";

import type { EntityMatch, SelfGraph, SelfGraphOptions } from "../src/index.js";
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

const ids = (matches: EntityMatch[]) => matches.map((m) => m.entity.id);

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "find");
  const graph = async (options: SelfGraphOptions = {}): Promise<SelfGraph> => {
    const g = open(options);
    for (const [name, type, aliases] of PEOPLE) await g.entities.create(name, type, { aliases });
    return g;
  };

  it("puts a declaration before call sites with its name", async () => {
    const g = open();
    for (let i = 0; i < 12; i++) {
      await g.entities.create("connect", "CallSite", { id: `callsite:m${String(i).padStart(2, "0")}.py:connect` });
    }
    await g.entities.create("connect", "Function", { id: "function:db.py:connect" });
    expect(ids(await g.entities.find("connect")).slice(0, 2)).toEqual([
      "function:db.py:connect",
      "callsite:m00.py:connect",
    ]);
  });

  it("drops invisible characters from stored names and aliases", async () => {
    const g = open();
    const joined = "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645";
    await g.insert.facts({
      entities: [
        { type: "Org", name: "Zeta\u200bCorp", aliases: ["Ze\u00adta\ufeff", "Z\u3164"] },
        { type: "Org", name: joined },
      ],
    });
    await g.insert.facts({ entities: [{ type: "Org", name: "Zeta\u2060Corp" }] });
    const stored = (await g.entities.get("org:zetacorp"))!;
    expect([stored.name, [...stored.aliases].sort()]).toEqual(["ZetaCorp", ["Z", "Zeta"]]);
    for (const name of ["ZetaCorp", "Zeta\u200bCorp"]) {
      expect((await g.entities.list({ name })).items.map((e) => e.id)).toEqual(["org:zetacorp"]);
    }
    expect((await g.retrieve("ZetaCorp")).context).toContain("ZetaCorp");
    expect((await g.entities.list({ name: joined })).items.map((e) => e.name)).toEqual([joined]);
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

  it("matches an external id exactly by system and id", async () => {
    const g = await graph();
    await g.entities.update("person:ann-lee", { external_ids: { crm: "42", github: "ann" } });
    await g.entities.update("company:ann", { external_ids: { crm: "42" } });
    await g.entities.update("person:ann", { external_ids: { crm: "420" } });
    const crm = (id: string, options = {}) => g.entities.find(null, { external_id: { crm: id }, ...options });
    expect(found(await crm("42"))).toEqual([
      ["company:ann", 1, "external_id"],
      ["person:ann-lee", 1, "external_id"],
    ]);
    expect(ids(await crm("42", { type: "Person" }))).toEqual(["person:ann-lee"]);
    expect(ids(await crm("42", { limit: 1 }))).toEqual(["company:ann"]);
    expect(await g.entities.find(null, { external_id: { CRM: "42" } })).toEqual([]);
    expect(await crm("4")).toEqual([]);
    expect(await g.entities.find(null, { external_id: { github: "Ann" } })).toEqual([]);
    expect(await g.entities.find(null, { external_id: { constructor: "x" } })).toEqual([]);
    await g.entities.update("company:ann", { external_ids: { crm: "99" } });
    expect(ids(await crm("42"))).toEqual(["person:ann-lee"]);
    await g.entities.delete("person:ann-lee");
    expect(await crm("42")).toEqual([]);
    const store = Object.assign(Object.create(g.store), { entitiesMatching: undefined });
    const scanned = await findEntities(store, g.namespace, null, {
      type: null,
      fuzzy: false,
      limit: 10,
      external_id: ["crm", "99"],
    });
    expect(found(scanned)).toEqual(found(await crm("99")));
  });
}

await forEachStore("entities.find", suite);
