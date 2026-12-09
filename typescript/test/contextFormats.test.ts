import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { countTokens, DEFAULT_SETTINGS, type RetrieveOptions } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { buildCli, forEachStore, freshGraphs, runCli, tempDir, tempKuzu } from "./helpers.js";

await forEachStore("context formats", (spec) => {
  const open = freshGraphs(spec, "context_formats");
  it("renders entity aliases and properties within the budget", async () => {
    const graph = open();
    await graph.insert.facts({
      entities: [{ type: "Person", name: "Ann", aliases: ["Annie"], properties: { title: "CTO" } }],
    });
    const line = "Ann [Person] (aka Annie) {title=CTO}";
    expect((await graph.retrieve("what is Ann's title")).context).toBe(`GRAPH | ${line}`);
    const json = await graph.retrieve("what is Ann's title", { context_format: "json" });
    expect(JSON.parse(json.context)).toEqual([{ kind: "entity", id: "person:ann", text: line, labels: [], n: null }]);
    const tight = await graph.retrieve("what is Ann's title", { budget_tokens: 5 });
    expect(countTokens(tight.context)).toBeLessThanOrEqual(5);
    expect(tight.context_records).toEqual([]);
    const trimmed = await graph.retrieve("what is Ann's title", { budget_tokens: 16, context_format: "markdown" });
    expect([trimmed.context, trimmed.context_records, trimmed.reason]).toEqual(["", [], "no_visible_context"]);
  });

  it("keeps every built-in format within the budget", async () => {
    const graph = open();
    const people = Array.from({ length: 60 }, (_, i) => ({
      type: "Person",
      name: `Person ${i}`,
      properties: { title: "engineer" },
    }));
    await graph.insert.facts({
      entities: [{ type: "Company", name: "Acme" }, ...people],
      relations: people.map((_, i) => ({
        from_entity: `person:person-${i}`,
        type: "WORKS_AT",
        to_entity: "company:acme",
      })),
    });
    for (const budget of [100, 500]) {
      for (const format of ["prompt", "compact", "markdown", "json"] as const) {
        const result = await graph.retrieve("who works at Acme", {
          budget_tokens: budget,
          numbered: true,
          context_format: format,
        });
        expect(countTokens(result.context), `${format} ${budget}`).toBeLessThanOrEqual(budget);
        expect(result.evidence?.map((e) => e.n)).toEqual(result.context_records.map((r) => r.n));
        expect(result.context_records.length).toBeGreaterThan(0);
      }
      const structured = await graph.retrieve("who works at Acme", { budget_tokens: budget, context_format: "json" });
      expect(JSON.parse(structured.context)).toEqual(structured.context_records);
    }
  });

  it("keeps the best seed record under a tight budget", async () => {
    const graph = open();
    const text =
      "NaviOS data is encrypted at rest with keys held in Orbitly's key vault. The security lead is Rashid Haddad, " +
      "who joined from Lumen Optics. Rashid Haddad runs the annual SOC 2 audit with the firm Aldermere Audit.";
    const others = [
      ["Company", "Orbitly"],
      ["Company", "Lumen Optics"],
      ["Company", "Aldermere Audit"],
      ["Certification", "SOC 2"],
      ["Software", "NaviOS"],
    ].map(([type, name]) => ({ type: type!, name: name! }));
    const links = [
      ["person:rashid-haddad", "WORKS_AT", "company:orbitly"],
      ["person:rashid-haddad", "FORMERLY_AT", "company:lumen-optics"],
      ["person:rashid-haddad", "RUNS_AUDIT", "certification:soc-2"],
      ["company:aldermere-audit", "AUDITS", "company:orbitly"],
      ["software:navios", "PROTECTED_BY", "certification:soc-2"],
    ];
    await graph.insert.text(text, {
      source_id: "security",
      facts: {
        entities: [{ type: "Person", name: "Rashid Haddad", properties: { title: "Security Lead" } }, ...others],
        relations: links.map(([from_entity, type, to_entity]) => ({ from_entity, type, to_entity })),
      },
    });
    const lines = (await graph.retrieve("who is the security lead", { budget_tokens: 120 })).context.split("\n");
    expect(lines[1]).toBe("GRAPH | Rashid Haddad [Person] {title=Security Lead}");
  });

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
