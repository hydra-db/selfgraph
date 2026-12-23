import { expect, it } from "vitest";
import type { z } from "zod";
import { buildProvider, KuzuStore, type Provider, SelfGraph } from "../src/index.js";

class StubProvider implements Provider {
  reranks = 0;

  async generate<T>({ output }: { output: z.ZodType<T> }): Promise<T> {
    return output.parse({
      entities: ["Amber", "Birch"].map((name) => ({ type: "Thing", name })),
      relations: [],
      preferences: [],
      decisions: [],
    });
  }

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map(() => [1]);
  }

  async rerank(query: string, texts: string[]): Promise<number[]> {
    this.reranks += 1;
    return texts.map((text) => Number(query === "signal" && text.includes("Birch")));
  }
}

it("uses one provider for extraction, embedding seeds, and reranking", async () => {
  for (const adapted of [false, true]) {
    for (const options of [
      { level: "max" as const },
      { seeds: "embeddings" as const, llm_tasks: { rerank: { enabled: true } } },
    ]) {
      const stub = new StubProvider();
      const provider = adapted ? buildProvider(stub, stub, { score: stub.rerank.bind(stub) }) : stub;
      await using graph = new SelfGraph(new KuzuStore(""), { provider, ...options });
      const inserted = await graph.insert.text("A note about two items.");
      expect(inserted.entities.map((entity) => entity.name).sort()).toEqual(["Amber", "Birch"]);
      const found = await graph.retrieve("signal", { numbered: true });
      expect(new Set(found.seeds.map((seed) => seed.id))).toEqual(new Set(["thing:amber", "thing:birch"]));
      expect(found.evidence?.map((item) => item.id)).toEqual(["thing:birch", "thing:amber"]);
      expect(found.tiers.rerank).toBe("custom");
      const off = await graph.retrieve("signal", { rerank: "off", numbered: true });
      expect(off.evidence?.map((item) => item.id)).toEqual(["thing:amber", "thing:birch"]);
    }
  }
});

it("reports which option must supply the provider capabilities", () => {
  expect(() => new SelfGraph(new KuzuStore(""), { provider: {} as Provider })).toThrow(
    expect.objectContaining({
      code: "invalid_argument",
      field: "provider",
      message: "provider must have generate, embed, and rerank methods",
    }),
  );
});

it("respects the cost cap and specific overrides with a provider", async () => {
  const provider = new StubProvider();
  await using capped = new SelfGraph(new KuzuStore(""), { provider, level: "max", max_tier: "balanced" });
  expect(capped.tiers).toMatchObject({ extraction: "regex", seeds: "bm25", rerank: "lexical" });
  await using graph = new SelfGraph(new KuzuStore(""), { provider, llm: provider, rerank: "off", seeds: "bm25" });
  expect(graph.tiers).toMatchObject({ extraction: "llm", seeds: "bm25", rerank: "off" });
});

it("makes the provider reranker available without switching it on", async () => {
  for (const options of [{}, { level: "balanced" as const }, { seeds: "embeddings" as const }]) {
    const provider = new StubProvider();
    await using graph = new SelfGraph(new KuzuStore(""), { provider, ...options });
    await graph.insert.text("A note about two items.");
    const found = await graph.retrieve("Amber");
    expect([graph.tiers.rerank, found.tiers.rerank, provider.reranks]).toEqual(["off", "off", 0]);
  }
});
