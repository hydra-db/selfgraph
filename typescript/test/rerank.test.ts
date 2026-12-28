import { join } from "node:path";
import { expect, it } from "vitest";

import { rerankTier } from "../src/access.js";
import { surfaceHint } from "../src/errors.js";
import type { Embedder, LLMClient, Reranker, SelfGraph, SelfGraphOptions } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { DEFAULT_SETTINGS } from "../src/runtime.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir, tempKuzu } from "./helpers.js";

const LINKS = [
  ["WORKS_AT", "company:acme"],
  ["LIVES_IN", "city:paris"],
  ["LIKES", "fruit:mango"],
];
const PLACES = [
  { type: "Person", name: "Ann" },
  { type: "Company", name: "Acme" },
  { type: "City", name: "Paris" },
  { type: "Fruit", name: "Mango" },
];
const LEXICAL = [
  "GRAPH [unsourced] | Ann -[LIVES_IN]-> Paris",
  "GRAPH | Paris [City]",
  "GRAPH | Ann [Person]",
  "GRAPH [unsourced] | Ann -[WORKS_AT]-> Acme",
  "GRAPH [unsourced] | Ann -[LIKES]-> Mango",
  "GRAPH | Acme [Company]",
  "GRAPH | Mango [Fruit]",
];

const NOTES = [
  "Ann leads the Paris office.",
  "Ann leads the Paris office now.",
  "Today Ann leads the Paris office.",
  "Ann joined from Oslo in May.",
];
const VARIED = [NOTES[0], NOTES[3], NOTES[1], NOTES[2]];

const judge: LLMClient = { generate: async <T>(args: { output: { parse(v: unknown): T } }) => args.output.parse({}) };

class FakeEmbedder implements Embedder {
  readonly calls: string[][] = [];

  async embed(texts: string[]): Promise<number[][]> {
    this.calls.push([...texts]);
    return texts.map((t) => [t.toLowerCase().split("mango").length - 1, 1]);
  }
}

const reranker = (scores: number[] | null = null): Reranker => ({
  score: async (_query, texts) => scores ?? texts.map((t) => t.length),
});
const body = (line: string): string => line.slice(line.indexOf(" | ") + 3);

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "rerank");
  const places = async (options: SelfGraphOptions = {}): Promise<SelfGraph> => {
    const g = open(options);
    await g.insert.facts({ entities: PLACES });
    await g.insert.facts({
      relations: LINKS.map(([t, e]) => ({ from_entity: "person:ann", type: t!, to_entity: e! })),
    });
    return g;
  };

  it("levels pick the rerank tier and the cap lowers it", async () => {
    expect(open({ level: "light" }).tiers.rerank).toBe("off");
    expect(open({ level: "max", llm: judge }).tiers.rerank).toBe("lexical");
    expect(open({ level: "max", llm: judge, embedder: new FakeEmbedder() }).tiers.rerank).toBe("embeddings");
    const capped = open({ max_tier: "balanced", embedder: new FakeEmbedder(), rerank: "embeddings" });
    expect(capped.tiers.rerank).toBe("lexical");
    expect(open({ reranker: reranker() }).tiers.rerank).toBe("custom");
    expect(open({ reranker: reranker(), rerank: "lexical" }).tiers.rerank).toBe("lexical");
    expect(() => open({ rerank: "embeddings" })).toThrow(/rerank 'embeddings' needs an embedder/);
    expect(() => open({ reranker: {} as Reranker })).toThrow("reranker must have a score method, got object");
    await expect(open().retrieve("Ann", { rerank: "best" as "off" })).rejects.toThrow(
      "rerank must be one of off, lexical, embeddings, got 'best'",
    );
  });

  it("numbers and evidence follow the reranked order", async () => {
    const cited = await (await places()).retrieve("Ann Paris", { rerank: "lexical", numbered: true });
    expect(cited.evidence!.map((e) => e.n)).toEqual(LEXICAL.map((_, i) => i + 1));
    expect(cited.evidence!.map((e) => e.text)).toEqual(LEXICAL.map(body));
    expect(cited.context.split("\n").slice(0, 2)).toEqual([
      "GRAPH [unsourced] #1 | Ann -[LIVES_IN]-> Paris",
      "GRAPH #2 | Paris [City]",
    ]);
    expect([cited.evidence![1]!.kind, cited.evidence![1]!.id]).toEqual(["entity", "city:paris"]);
  });

  it("lexical reranks the context before the budget and keeps the subgraph", async () => {
    const g = await places();
    const off = await g.retrieve("Ann Paris");
    const ranked = await g.retrieve("Ann Paris", { rerank: "lexical" });
    expect(ranked.tiers.rerank).toBe("lexical");
    expect(ranked.context.split("\n")).toEqual(LEXICAL);
    expect(off.context.split("\n").sort()).toEqual([...LEXICAL].sort());
    expect([ranked.seeds, ranked.subgraph]).toEqual([off.seeds, off.subgraph]);
    const tight = (await g.retrieve("Ann Paris", { rerank: "lexical", budget_tokens: 22 })).context.split("\n");
    expect(tight).toEqual(LEXICAL.slice(0, tight.length));
    expect(tight).toContain("GRAPH | Paris [City]");
    expect((await g.retrieve("Ann Paris", { budget_tokens: 22 })).context).not.toContain("GRAPH | Paris [City]");
  });

  it("lexical rerank does not score the entity type label", async () => {
    const g = open();
    const firms = [0, 1, 2, 3, 4, 5].map((i) => `Firm${i}`);
    const entities = [
      { type: "Person", name: "Ann" },
      ...["Acme", ...firms].map((name) => ({ type: "Company", name })),
    ];
    const links = [["WORKS_AT", "Acme"], ...firms.map((n) => ["VISITED", n])];
    const relations = links.map(([type, n]) => ({
      from_entity: "person:ann",
      type: type!,
      to_entity: `company:${n!.toLowerCase()}`,
    }));
    await g.insert.facts({ entities, relations });
    const result = await g.retrieve("which company employs Ann", { rerank: "lexical", budget_tokens: 60 });
    expect(result.context).toContain("Ann -[WORKS_AT]-> Acme");
  });

  it.each(["off", "lexical"] as const)("diversity moves repeats down before the budget: %s", async (rerank) => {
    const g = open({ rerank, extractor: { extract: async () => ({ entities: [] }) } });
    for (const [i, text] of NOTES.entries()) await g.insert.text(text, { source_id: `note${i}` });
    const plain = await g.retrieve("Ann Paris office");
    expect(plain.context_records.map((r) => r.text)).toEqual(NOTES);
    const varied = await g.retrieve("Ann Paris office", { diversity: 0.8, numbered: true });
    expect(varied.evidence!.map((e) => e.text)).toEqual(VARIED);
    expect(varied.evidence!.map((e) => e.n)).toEqual([1, 2, 3, 4]);
    expect(varied.tiers).toEqual(plain.tiers);
    for (const [diversity, order] of [
      [0, NOTES],
      [0.8, VARIED],
    ] as const) {
      const tight = (await g.retrieve("Ann Paris office", { budget_tokens: 40, diversity })).context_records;
      expect(tight.map((r) => r.text).slice(0, 2)).toEqual(order.slice(0, 2));
      expect(tight.length).toBeLessThan(NOTES.length);
    }
  });

  it("gives context records the rerank score only when a tier ran", async () => {
    const g = await places({ reranker: reranker() });
    const ranked = (await g.retrieve("Ann", { numbered: true })).context_records;
    expect(ranked.map((r) => r.score)).toEqual(ranked.map((r) => r.text.length));
    for (const options of [{ rerank: "off" as const }, { rerank: "off" as const, diversity: 0.5 }]) {
      const records = (await g.retrieve("Ann", options)).context_records;
      expect(new Set(records.map((r) => r.score))).toEqual(new Set([null]));
    }
  });

  it("diversity scales reranker scores too far apart to subtract", async () => {
    const extractor = { extract: async () => ({ entities: [] }) };
    const g = open({ extractor, reranker: reranker([1e308, 9e307, 8e307, -1e308]) });
    for (const [i, text] of NOTES.entries()) await g.insert.text(text, { source_id: `note${i}` });
    const varied = await g.retrieve("Ann Paris office", { diversity: 0.8 });
    expect(varied.context_records.map((r) => r.text)).toEqual(VARIED);
  });

  it("diversity reorders graph records and keeps the subgraph", async () => {
    const g = await places();
    const plain = await g.retrieve("Ann Paris", { rerank: "lexical" });
    const varied = await g.retrieve("Ann Paris", { rerank: "lexical", diversity: 1 });
    expect(varied.context.split("\n").slice(0, 3)).toEqual([LEXICAL[0], LEXICAL[5], LEXICAL[6]]);
    expect(varied.context.split("\n").sort()).toEqual([...LEXICAL].sort());
    expect([varied.seeds, varied.subgraph]).toEqual([plain.seeds, plain.subgraph]);
  });

  it.each([
    [1.5, "between 0 and 1, got 1.5"],
    [-0.1, "between 0 and 1, got -0.1"],
    [Number.NaN, "a finite number"],
    [true, "a number, got bool"],
  ])("rejects a diversity of %s", async (diversity, problem) => {
    await expect(open().retrieve("Ann", { diversity: diversity as number })).rejects.toMatchObject({
      message: expect.stringContaining(`diversity must be ${problem}`),
      field: "diversity",
    });
  });

  it("embeddings and a custom reranker order the records", async () => {
    const embedder = new FakeEmbedder();
    const g = await places({ embedder });
    const order = (await g.retrieve("mango")).context.split("\n").map(body);
    const lines = (await g.retrieve("mango", { rerank: "embeddings" })).context.split("\n");
    expect(lines.slice(0, 2)).toEqual(["GRAPH [unsourced] | Ann -[LIKES]-> Mango", "GRAPH | Mango [Fruit]"]);
    expect(embedder.calls).toEqual([["mango"], order]);
    const custom = (await (await places({ reranker: reranker() })).retrieve("Ann")).context.split("\n");
    expect(custom).toEqual([...custom].sort((a, b) => body(b).length - body(a).length));
    await expect((await places({ reranker: reranker([1]) })).retrieve("Ann")).rejects.toThrow(
      "reranker returned 1 scores for 7 records",
    );
    await expect((await places({ reranker: reranker(Array(7).fill(Number.NaN)) })).retrieve("Ann")).rejects.toThrow(
      "reranker scores must be finite numbers",
    );
  });
}

await forEachStore("rerank", suite);

it("passes diversity from the CLI and MCP", async () => {
  buildCli();
  const uri = join(tempDir("sg-diversity-"), "graph.kuzu");
  const cli = (...args: string[]) =>
    runCli(["--store", "kuzu", "--uri", uri, ...args], { env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined } });
  const passages = (found: unknown): string[] =>
    (found as { context_records: Array<{ kind: string; text: string }> }).context_records
      .filter((r) => r.kind === "passage")
      .map((r) => r.text);
  for (const [i, text] of NOTES.entries()) cli("insert", "text", text, "--source-id", `note${i}`);
  expect(passages(cli("retrieve", "Ann Paris office", "--diversity", "0.8").out)).toEqual(VARIED);
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-diversity-mcp-") });
  try {
    for (const [i, text] of NOTES.entries()) await callTool("insert_text", { text, source_id: `note${i}` });
    const args = { query: "Ann Paris office", diversity: 0.8, include_subgraph: true };
    expect(passages((await callTool("retrieve", args)).result)).toEqual(VARIED);
  } finally {
    await close();
  }
}, 120_000);

it("rewords the rerank embedder hint for the CLI", () => {
  expect(() => rerankTier("embeddings", null, "max")).toThrow(
    "rerank 'embeddings' needs an embedder: pass embedder= to SelfGraph to rerank by embeddings",
  );
  expect(
    surfaceHint("rerank 'embeddings' needs an embedder: pass embedder= to SelfGraph to rerank by embeddings"),
  ).toBe("rerank 'embeddings' needs an embedder: which only the SDK can take; use --rerank lexical here");
});
