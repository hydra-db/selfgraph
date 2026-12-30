import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { fromNeo4jOntology, fromOssie, toOssie, type ValidationError } from "../src/index.js";
import { Schema } from "../src/schema.js";
import { buildCli, captureWarnings, runCli, tempDir } from "./helpers.js";

const thrown = (run: () => unknown): ValidationError => {
  try {
    run();
  } catch (err) {
    return err as ValidationError;
  }
  return expect.unreachable("expected a ValidationError");
};

describe("Neo4j graph schema interop", () => {
  it("reads types ignoring case and refuses what it cannot read", async () => {
    const properties = [{ name: "email", type: "string" }, { name: "age", type: "Integer" }, { name: "note" }];
    const { result: schema, warnings } = await captureWarnings(() =>
      fromNeo4jOntology({ node_types: [{ label: "Person", properties }] }),
    );
    expect(schema.entities[0]!.properties.map((p) => [p.name, p.type])).toEqual([
      ["email", "string"],
      ["age", "integer"],
      ["note", "string"],
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("neo4j ontology: Person.note has no type and is read as STRING");
    expect(() =>
      fromNeo4jOntology({ node_types: [{ label: "Person", properties: [{ name: "email", required: "yes" }] }] }),
    ).toThrow(/^Person.properties\[0\].required must be true or false, got 'yes'$/);
    const unset = {
      node_types: [{ label: "Person", properties: [{ name: "email", type: "STRING", required: null }] }],
    };
    expect(() => fromNeo4jOntology(unset)).toThrow(
      expect.objectContaining({
        field: "required",
        message: "Person.properties[0].required must be true or false, got None",
      }),
    );
    expect(() => fromNeo4jOntology({ node_types: [{ label: ["Person", "Employee"] }] })).toThrow(
      "node_types[0].label must be one label, got ['Person', 'Employee']; a node type has one label, " +
        "and multi-label nodes are not supported",
    );
  });
});

const OSSIE = JSON.parse(readFileSync(new URL("../../tests/fixtures/ossie.json", import.meta.url), "utf8"));

describe("Ossie import", () => {
  it.each(["round_trip", "built_in_names"])("is the inverse of the export for %s", (name) => {
    const schema = Schema.parse(OSSIE[name]);
    expect(fromOssie(toOssie(schema))).toEqual({ schema, warnings: [] });
  });

  it.each(OSSIE.malformed as Array<[unknown, string]>)("rejects a malformed document %j", (document, message) => {
    const error = thrown(() => fromOssie(document));
    expect([error.message, error.code]).toEqual([message, "invalid_argument"]);
  });

  it("runs on the CLI with warnings on stderr", () => {
    buildCli();
    const result = runCli(["schema", "import", "--from", "ossie", "-"], {
      input: JSON.stringify(OSSIE.document),
      env: { SELFGRAPH_STORE: "kuzu", SELFGRAPH_URI: join(tempDir("sg-ossie-"), "g.db") },
    });
    expect(result.out).toEqual(Schema.parse(OSSIE.schema));
    for (const warning of OSSIE.warnings) expect(result.err).toContain(`schema import: ${warning}`);
  });
});
