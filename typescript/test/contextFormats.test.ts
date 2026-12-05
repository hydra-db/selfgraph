import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type RetrieveOptions } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { buildCli, forEachStore, freshGraphs, runCli, tempDir, tempKuzu } from "./helpers.js";

await forEachStore("context formats", (spec) => {
  const open = freshGraphs(spec, "context_formats");
  it("renders the same records and trust labels in every format", async () => {
    const graph = open();
    const names = ["Ada", ...Array.from({ length: 49 }, (_, i) => `Leaf ${i}`)];
    await graph.insert.facts({
      entities: ["Hub", ...names].map((name) => ({ type: "Thing", name })),
      relations: names.map((name, i) => ({
        id: `relation:has-${i}`,
        from_entity: "thing:hub",
        type: "HAS",
        to_entity: `thing:${name.toLowerCase()}`,
      })),
    });
    const relationId = "relation:has-0";
    await graph.relations.certify(relationId, { by: "reviewer" });
    const retrieve = (options: RetrieveOptions = {}) =>
      graph.retrieve(null, { entity_ids: ["thing:ada"], depth: 1, skip_hubs: true, numbered: 3, ...options });

    const prompt = await retrieve();
    expect(prompt.context).toBe(
      "GRAPH [certified] (via hub) #3 | Hub -[HAS]-> Ada\nGRAPH #4 | Ada [Thing]\nGRAPH #5 | Hub [Thing]",
    );
    expect((await retrieve({ context_format: "prompt" })).context).toBe(prompt.context);
    expect((await retrieve({ context_format: "compact" })).context).toBe(prompt.context.split("\n").join(" || "));
    expect((await retrieve({ context_format: "markdown" })).context).toBe(
      prompt.context
        .split("\n")
        .map((line) => `- \` ${line} \``)
        .join("\n"),
    );

    const structured = await retrieve({ context_format: "json" });
    const records = JSON.parse(structured.context);
    expect(records).toEqual(structured.context_records);
    expect(structured.context_records).toEqual(prompt.context_records);
    expect(structured.evidence).toEqual(prompt.evidence);
    expect(records[0]).toEqual({
      kind: "relation",
      id: relationId,
      text: "Hub -[HAS]-> Ada",
      labels: ["certified", "via_hub"],
      n: 3,
    });
    expect(
      (
        await retrieve({
          context_format: ({ subgraph, records }) => `${subgraph.relations[0]!.id}:${records[0]!.labels.join(",")}`,
        })
      ).context,
    ).toBe(`${relationId}:certified,via_hub`);
    expect(JSON.parse((await retrieve({ context_format: "json", budget_tokens: 1 })).context)).toEqual([]);
    for (const format of ["xml", () => 42]) {
      await expect(retrieve({ context_format: format as never })).rejects.toMatchObject({ field: "context_format" });
    }
  });
});

beforeAll(buildCli);
afterAll(close);

it("selects the context format through the CLI and MCP", async () => {
  const file = join(tempDir("sg-context-cli-"), "graph.kuzu");
  const cli = (args: string[]) =>
    runCli(["--store", "kuzu", "--uri", file, "retrieve", "unknown", ...args], {
      env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined },
    });
  expect(cli(["--context-format", "json", "--context-only"])).toMatchObject({ code: 0, out: [] });
  expect(cli(["--context-format", "xml"])).toMatchObject({
    code: 2,
    err: expect.stringContaining("context_format must be one of prompt, compact, markdown, json or a renderer"),
  });
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-context-mcp-"), namespace: "context_mcp" });
  const found = await callTool("retrieve", { query: "unknown", context_format: "json" });
  expect(found).toMatchObject({ isError: false, result: { context: "[]" } });
});
