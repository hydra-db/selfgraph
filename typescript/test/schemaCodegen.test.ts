import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

import { generateSchemaTypes, KuzuStore, SelfGraph } from "../src/index.js";
import { tempDir, tempKuzu } from "./helpers.js";

it("type checks generated writes and reads validated models through the graph", async () => {
  const spec = {
    entities: [
      { name: "Being", properties: [{ name: "age", type: "integer", required: true }] },
      { name: "Person", parent: "Being" },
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
