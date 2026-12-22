import { describe, expect, it } from "vitest";

import { fromNeo4jOntology, toNeo4jOntology, type ValidationError } from "../src/index.js";
import { asSchema, Schema } from "../src/schema.js";
import { captureWarnings } from "./helpers.js";

const NEO4J = {
  node_types: [
    {
      label: "Person",
      description: "A human",
      properties: [
        { name: "name", type: "STRING", description: "full name" },
        { name: "born", type: "DATE", description: "" },
        { name: "home", type: "POINT", description: "" },
      ],
      additional_properties: false,
    },
    "Company",
    { label: "City", properties: [{ name: "pop", type: "INTEGER", required: true }] },
  ],
  relationship_types: [
    { label: "WORKS_FOR", description: "employment", properties: [{ name: "since", type: "FLOAT" }] },
    { label: "KNOWS" },
  ],
  patterns: [
    ["Person", "WORKS_FOR", "Company"],
    { source: "Person", relationship: "LIVES_IN", target: "City" },
    ["Company", "LIVES_IN", "City"],
    ["Person", "KNOWS", "Person"],
  ],
  constraints: [
    { type: "EXISTENCE", property_names: ["name"], node_type: "Person" },
    { type: "UNIQUENESS", property_names: ["name"], node_type: "Person" },
    { type: "KEY", property_name: "since", relationship_type: "WORKS_FOR" },
  ],
  additional_node_types: false,
  indexes: [],
};

const personNode = (body: Record<string, unknown> = {}): Record<string, unknown> => ({ label: "Person", ...body });

const thrown = (run: () => unknown): ValidationError => {
  try {
    run();
  } catch (err) {
    return err as ValidationError;
  }
  return expect.unreachable("expected a ValidationError");
};

describe("Neo4j graph schema interop", () => {
  it.each([
    [
      {
        node_types: [
          personNode({ properties: [{ name: "name", required: true }] }),
          personNode({ properties: [{ name: "age" }] }),
        ],
      },
      { entities: [{ name: "Person" }, { name: "Person" }] },
      "entities[1].name",
    ],
    [
      {
        node_types: [
          personNode({ properties: [{ name: "age" }] }),
          personNode({ properties: [{ name: "name", required: true }] }),
        ],
      },
      { entities: [{ name: "Person" }, { name: "Person" }] },
      "entities[1].name",
    ],
    [
      {
        relationship_types: [
          { label: "KNOWS", properties: [{ name: "since", required: true }] },
          { label: "KNOWS", properties: [{ name: "note" }] },
        ],
      },
      { relations: [{ type: "KNOWS" }, { type: "KNOWS" }] },
      "relations[1].type",
    ],
    [{ nodeTypes: ["Person", "Person"] }, { entities: [{ name: "Person" }, { name: "Person" }] }, "entities[1].name"],
    [
      {
        node_types: [personNode({ properties: [{ name: "name" }] }), personNode()],
        constraints: [{ type: "EXISTENCE", node_type: "Person", property_names: ["name"] }],
      },
      { entities: [{ name: "Person" }, { name: "Person" }] },
      "entities[1].name",
    ],
    [
      { relationship_types: ["constructor", "constructor"] },
      { relations: [{ type: "constructor" }, { type: "constructor" }] },
      "relations[1].type",
    ],
  ])("rejects duplicate labels like the direct schema (%j)", (ontology, direct, field) => {
    const viaDirect = thrown(() => asSchema(direct as never));
    const viaImport = thrown(() => fromNeo4jOntology(ontology));
    expect(viaImport.code).toBe("invalid_argument");
    expect(viaImport.field).toBe(field);
    expect([viaImport.code, viaImport.field, viaImport.message, viaImport.hint]).toEqual([
      viaDirect.code,
      viaDirect.field,
      viaDirect.message,
      viaDirect.hint,
    ]);
  });

  it("maps types, patterns, and constraints, and lists what it drops", async () => {
    const { result: schema, warnings: lines } = await captureWarnings(() => fromNeo4jOntology(NEO4J));
    const [person, company, city] = schema.entities;
    expect([person!.name, person!.description]).toEqual(["Person", "A human"]);
    expect(person!.properties.map((p) => [p.name, p.type, p.required, p.description])).toEqual([
      ["name", "string", true, "full name"],
      ["born", "datetime", false, null],
      ["home", "json", false, null],
    ]);
    expect([company!.name, company!.properties]).toEqual(["Company", []]);
    expect(city!.properties.map((p) => [p.name, p.type, p.required])).toEqual([["pop", "integer", true]]);
    const [works, knows, lives] = schema.relations;
    expect([works!.type, works!.description, works!.from.types, works!.to.types]).toEqual([
      "WORKS_FOR",
      "employment",
      ["Person"],
      ["Company"],
    ]);
    expect(works!.properties.map((p) => [p.name, p.type, p.required])).toEqual([["since", "float", true]]);
    expect([knows!.from.types, knows!.to.types]).toEqual([["Person"], ["Person"]]);
    expect([lives!.type, lives!.from.types, lives!.to.types]).toEqual(["LIVES_IN", ["Person", "Company"], ["City"]]);
    expect(lines.join("\n")).toContain("Person.home type POINT maps to json");
    const dropped = lines.filter((l) => l.includes("dropped"));
    expect(dropped).toHaveLength(1);
    for (const key of [
      "additional_node_types",
      "indexes",
      "Person.additional_properties",
      "constraints[1] UNIQUENESS on Person(name)",
      "constraints[2] KEY uniqueness on WORKS_FOR(since)",
    ]) {
      expect(dropped[0]).toContain(key);
    }
  });

  it("warns on export about fields without a Neo4j counterpart", async () => {
    const schema = Schema.parse({
      name: "s",
      entities: [{ name: "Person", parent: "Agent", properties: [{ name: "blob", type: "json" }] }, { name: "Agent" }],
      relations: [{ type: "OWNS", from: { types: ["Person"], max_count: 1 } }],
    });
    const { result, warnings } = await captureWarnings(() => toNeo4jOntology(schema));
    const out = result as {
      patterns: unknown[];
      node_types: Array<{ properties: Array<{ type: string }> }>;
    };
    expect(out.patterns).toEqual([]);
    expect(out.node_types[0]!.properties[0]!.type).toBe("STRING");
    for (const key of [
      "name",
      "Person.parent",
      "Person.blob json type",
      "OWNS endpoint types on one side only",
      "OWNS.from",
    ]) {
      expect(warnings.join("\n")).toContain(key);
    }
  });

  it("names every field it drops, and the round trip loses", async () => {
    const schema = Schema.parse({
      name: "s",
      entities: [
        {
          name: "Person",
          aliases: ["Human"],
          synonyms: ["individual"],
          certified: true,
          mappings: [{ source: "crm", table: "users" }],
          definitions: [{ name: "seniority", expression: "count(Job)" }],
        },
        { name: "Company" },
      ],
      relations: [
        { type: "OWNS", synonyms: ["holds"], certified: true, from: { types: ["Person"] }, to: { types: ["Company"] } },
      ],
    });
    const { result, warnings } = await captureWarnings(() => toNeo4jOntology(schema));
    const out = result as { node_types: Array<{ aliases?: string[] }> };
    expect(out.node_types[0]!.aliases).toEqual(["Human"]);
    const named = new Set(
      warnings
        .join("\n")
        .split(":")
        .pop()!
        .split(",")
        .map((part) => part.trim()),
    );
    const spelled: Record<string, string> = { certified: "certified flag" };
    const restored = fromNeo4jOntology(out as never);
    const pairs: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ...schema.entities.map((entity, i) => [entity.name, entity, restored.entities[i]!] as [string, never, never]),
      ...schema.relations.map(
        (relation, i) => [relation.type, relation, restored.relations[i]!] as [string, never, never],
      ),
    ];
    for (const [name, before, after] of pairs) {
      for (const field of ["aliases", "synonyms", "certified", "mappings", "definitions"]) {
        if (JSON.stringify(before[field]) === JSON.stringify(after[field])) continue;
        const key = `${name}.${spelled[field] ?? field}`;
        expect(named, `${key} was lost without being named`).toContain(key);
      }
    }
  });
});
