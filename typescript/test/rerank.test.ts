import { expect, it } from "vitest";
import type { Embedder, LLMClient, Reranker } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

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

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "rerank");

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
}

await forEachStore("rerank", suite);
