import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

import { generateSchemaTypes, KuzuStore, SelfGraph } from "../src/index.js";
import { runCli, tempDir, tempKuzu } from "./helpers.js";

const schema = {
  entities: [{ name: "Person", properties: [{ name: "age", type: "integer", required: true }] }],
  relations: [{ type: "knows", properties: [{ name: "since-date", type: "datetime" }] }],
} satisfies Parameters<typeof generateSchemaTypes>[0];

it("generates the TypeScript module from schema JSON without a connection", () => {
  const dir = tempDir("sg-codegen-");
  const path = join(dir, "schema.json");
  writeFileSync(path, JSON.stringify(schema));
  const source = generateSchemaTypes(schema);
  expect(source).toMatchInlineSnapshot(`
    "import { checkGeneratedProperties, type SelfGraph, type Entity, type Relation } from "@hydradb/selfgraph";

    export type PersonProperties = {
      "age": number;
    };
    const _PersonSpecs = [
      {"name":"age","type":"integer","required":true},
    ] as const;

    export interface Person {
      id: string;
      type: "Person";
      name: string;
      properties: PersonProperties;
    }

    export const Person = {
      async create(graph: SelfGraph, name: string, properties: PersonProperties): Promise<Entity> {
        const checked = checkGeneratedProperties("entity", "Person", properties, _PersonSpecs);
        return graph.entities.create(name, "Person", { properties: checked });
      },
      async get(graph: SelfGraph, id: string): Promise<Person | null> {
        const value = await graph.entities.get(id);
        if (value === null || value.type !== "Person") return null;
        const checked = checkGeneratedProperties("entity", id, value.properties, _PersonSpecs);
        return { id: value.id, type: value.type, name: value.name, properties: checked as PersonProperties };
      },
    };

    export type KnowsProperties = {
      "since-date"?: string | null;
    };
    const _KnowsSpecs = [
      {"name":"since-date","type":"datetime","required":false},
    ] as const;

    export interface Knows {
      id: string;
      type: "KNOWS";
      from_entity: string;
      to_entity: string;
      properties: KnowsProperties;
    }

    export const Knows = {
      async create(graph: SelfGraph, from_entity: string, to_entity: string, properties: KnowsProperties): Promise<Relation> {
        const checked = checkGeneratedProperties("relation", "KNOWS", properties, _KnowsSpecs);
        return graph.relations.create(from_entity, "KNOWS", to_entity, { properties: checked });
      },
      async get(graph: SelfGraph, id: string): Promise<Knows | null> {
        const value = await graph.relations.get(id);
        if (value === null || value.type !== "KNOWS") return null;
        const checked = checkGeneratedProperties("relation", id, value.properties, _KnowsSpecs);
        return { id: value.id, type: value.type, from_entity: value.from_entity, to_entity: value.to_entity, properties: checked as KnowsProperties };
      },
    };
    "
  `);
  for (const input of [path, "-"]) {
    expect(
      runCli(["schema", "codegen", input], {
        input: JSON.stringify(schema),
        env: { SELFGRAPH_STORE: "kuzu", SELFGRAPH_URI: "/dev/null/unreachable" },
      }),
    ).toEqual({ code: 0, err: "", out: source });
  }
});

it("type checks generated writes and reads validated models through the graph", async () => {
  const spec = {
    entities: [
      { name: "Being", properties: [{ name: "age", type: "integer", required: true }] },
      { name: "Person", parent: "Being", properties: [{ name: "size", enum: ["s", "l"] }] },
      { name: "Person Properties", properties: [{ name: "metadata", type: "json" }] },
    ],
    relations: [{ type: "person", properties: [{ name: "since-date", type: "datetime", required: true }] }],
  } satisfies Parameters<typeof generateSchemaTypes>[0];
  const source = generateSchemaTypes(spec);
  const path = join(tempDir("sg-generated-"), "models.ts");
  writeFileSync(
    path,
    `${source}
export async function check(graph: SelfGraph) {
  // @ts-expect-error age is required
  await Person.create(graph, "Ada", {});
  // @ts-expect-error age must be a number
  await Person.create(graph, "Ada", {age: "42"});
  // @ts-expect-error the relation property is required
  await Person2.create(graph, "person:ada", "person:bea", {});
  const person = await Person.get(graph, "person:ada");
  const age: number | undefined = person?.properties.age;
  return age;
}
`,
  );
  const sdkTypes = fileURLToPath(new URL("../dist/index.d.ts", import.meta.url));
  const program = ts.createProgram([path], {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ES2022,
    strict: true,
    exactOptionalPropertyTypes: true,
    noUnusedLocals: true,
    skipLibCheck: true,
    types: [],
    paths: { "@hydradb/selfgraph": [sdkTypes] },
  });
  expect(
    ts.getPreEmitDiagnostics(program).map((item) => ts.flattenDiagnosticMessageText(item.messageText, "\n")),
  ).toEqual([]);
  const sdk = new URL("../dist/index.js", import.meta.url).href;
  const { outputText } = ts.transpileModule(source.replace('"@hydradb/selfgraph"', JSON.stringify(sdk)), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  const { Person, Person2 } = await import(`data:text/javascript,${encodeURIComponent(outputText)}`);
  const graph = new SelfGraph(new KuzuStore(tempKuzu("sg-codegen-graph-")), { schema: spec, schema_mode: "off" });
  try {
    await expect(Person.create(graph, "Rejected", {})).rejects.toMatchObject({ code: "schema_violation" });
    expect(await graph.entities.get("person:rejected")).toBeNull();
    await expect(Person.create(graph, "Rejected", { age: 1, size: "m" })).rejects.toThrow(
      "'size' should be one of ['s', 'l']",
    );
    const ada = await Person.create(graph, "Ada", { age: 42 });
    const bea = await graph.entities.create("Bea", "Person", { properties: { age: 37 } });
    expect(await Person.get(graph, ada.id)).toMatchObject({ type: "Person", properties: { age: 42 } });
    expect(await Person.get(graph, "person:missing")).toBeNull();
    const parent = await graph.entities.create("Parent", "Being", { properties: { age: 70 } });
    expect(await Person.get(graph, parent.id)).toBeNull();
    const legacy = await graph.entities.create("Legacy", "Person");
    await expect(Person.get(graph, legacy.id)).rejects.toMatchObject({ code: "schema_violation" });
    await expect(Person2.create(graph, ada.id, bea.id, { "since-date": "invalid" })).rejects.toMatchObject({
      code: "schema_violation",
    });
    const edge = await Person2.create(graph, ada.id, bea.id, { "since-date": "2024-05-01" });
    expect(await Person2.get(graph, edge.id)).toMatchObject({
      type: "PERSON",
      properties: { "since-date": "2024-05-01" },
    });
  } finally {
    await graph.close();
  }
});
