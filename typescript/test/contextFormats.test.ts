import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ContextEvidence,
  type ContextRecord,
  countTokens,
  DEFAULT_SETTINGS,
  type RetrieveOptions,
} from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { buildCli, forEachStore, freshGraphs, tempKuzu } from "./helpers.js";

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
    const entity = { kind: "entity", id: "person:ann", text: line, labels: [], n: null };
    expect(JSON.parse(json.context)).toEqual([{ ...entity, source_id: null, source_version: null, source_ids: [] }]);
    const tight = await graph.retrieve("what is Ann's title", { budget_tokens: 5 });
    expect(countTokens(tight.context)).toBeLessThanOrEqual(5);
    expect(tight.context_records).toEqual([]);
    const trimmed = await graph.retrieve("what is Ann's title", { budget_tokens: 16, context_format: "markdown" });
    expect([trimmed.context, trimmed.context_records, trimmed.reason]).toEqual(["", [], "no_visible_context"]);
  });

  it("sets the reason from the records in every format", async () => {
    const graph = open();
    const formats: RetrieveOptions["context_format"][] = ["prompt", "compact", "markdown", "json", () => "custom"];
    const reasons = (query: string, options: RetrieveOptions = {}) =>
      Promise.all(formats.map(async (f) => (await graph.retrieve(query, { ...options, context_format: f })).reason));
    expect(await reasons("who is ann")).toEqual(Array(5).fill("empty_graph"));
    await graph.entities.create("Ann", "Person");
    expect(await reasons("zzz")).toEqual(Array(5).fill("no_seeds_matched"));
    expect((await reasons("who is ann", { budget_tokens: 1 })).slice(0, 4)).toEqual(
      Array(4).fill("no_visible_context"),
    );
    expect(await reasons("who is ann")).toEqual(Array(5).fill(null));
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
      "GRAPH [certified] [unsourced] (via hub) #3 | Hub -[HAS]-> Ada\nGRAPH #4 | Ada [Thing]\nGRAPH #5 | Hub [Thing]",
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
      labels: ["certified", "unsourced", "via_hub"],
      n: 3,
      source_id: null,
      source_version: null,
      source_ids: [],
    });
    expect(
      (
        await retrieve({
          context_format: ({ subgraph, records }) => `${subgraph.relations[0]!.id}:${records[0]!.labels.join(",")}`,
        })
      ).context,
    ).toBe(`${relationId}:certified,unsourced,via_hub`);
    expect(JSON.parse((await retrieve({ context_format: "json", budget_tokens: 1 })).context)).toEqual([]);
    for (const format of ["xml", () => 42]) {
      await expect(retrieve({ context_format: format as never })).rejects.toMatchObject({ field: "context_format" });
    }
  });

  it("marks records with no evidence as unsourced", async () => {
    const graph = open();
    const board = [
      { id: "hypothesis:leak", type: "Hypothesis", name: "cache leak" },
      { id: "observation:heap", type: "Observation", name: "heap dump" },
      { id: "observation:gc", type: "Observation", name: "gc pauses" },
    ];
    const heap = { from_entity: "observation:heap", type: "SUPPORTS", to_entity: "hypothesis:leak" };
    const gc = { from_entity: "observation:gc", type: "SUPPORTS", to_entity: "hypothesis:leak" };
    const preference = { subject_entity: "observation:gc", key: "cause", value_entity: "hypothesis:leak" };
    const decision = { title: "Cap the cache", outcome_entity: "hypothesis:leak" };
    const evidence = [{ source_id: "obs:heap", quote: "LRU cache holding 3.1 GB" }];
    await graph.insert.facts({ entities: board, relations: [{ ...heap, evidence }] });
    await graph.insert.facts({ relations: [gc], preferences: [preference], decisions: [decision] });
    const marks = (result: { context_records: ContextRecord[] }) =>
      result.context_records
        .filter((r) => r.kind !== "passage" && r.kind !== "entity")
        .map((r) => [r.kind, r.labels, r.source_ids]);

    const unsourced = [
      ["preference", ["unsourced"], []],
      ["decision", ["unsourced"], []],
    ];
    const now = await graph.retrieve("cache leak");
    expect(now.context.split("\n").slice(0, 4)).toEqual([
      "GRAPH | heap dump -[SUPPORTS]-> cache leak",
      "GRAPH [unsourced] | gc pauses -[SUPPORTS]-> cache leak",
      "GRAPH [unsourced] | gc pauses prefers cache leak (cause)",
      "GRAPH [unsourced] | Decision: Cap the cache; outcome cache leak",
    ]);
    expect(marks(now)).toEqual([["relation", [], ["obs:heap"]], ["relation", ["unsourced"], []], ...unsourced]);
    const compact = await graph.retrieve("cache leak", { context_format: "compact" });
    expect(
      compact.context.startsWith(
        "GRAPH | heap dump -[SUPPORTS]-> cache leak || GRAPH [unsourced] | gc pauses -[SUPPORTS]-> cache leak",
      ),
    ).toBe(true);
    const json = await graph.retrieve("cache leak", { context_format: "json" });
    const records = JSON.parse(json.context) as ContextRecord[];
    expect(records.filter((r) => r.kind === "relation").map((r) => r.labels)).toEqual([[], ["unsourced"]]);

    const learned = new Date();
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    const facts = { relations: [{ ...gc, evidence: [{ quote: "The gc pauses grow with the cache." }] }] };
    await graph.insert.text("The gc pauses grow with the cache.", {
      source_id: "obs:gc",
      facts: { ...facts, preferences: [preference], decisions: [decision] },
    });
    const then = await graph.retrieve("cache leak", { known_at: learned });
    expect(marks(then)).toEqual([["relation", [], ["obs:heap"]], ["relation", ["unsourced"], []], ...unsourced]);
    expect(marks(await graph.retrieve("cache leak")).map(([, labels]) => labels)).toEqual([[], [], [], []]);
  });
});

beforeAll(buildCli);
afterAll(close);

it("lists the sources of numbered evidence through MCP", async () => {
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-sources-mcp-"), namespace: "sources_mcp" });
  await callTool("insert_text", { text: "Ann Lee joined Globex in March.", source_id: "notes/a.md" });
  const found = await callTool("retrieve", { query: "Ann Lee Globex", numbered: true });
  const evidence = (found.result as { evidence: ContextEvidence[] }).evidence;
  expect(new Set(evidence.map((e) => e.source_id))).toEqual(new Set(["notes/a.md"]));
  expect(evidence[0]!.source_version).toBe(evidence[0]!.id.slice(0, evidence[0]!.id.lastIndexOf(":chunk:")));
});
