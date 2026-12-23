import { expect, it, vi } from "vitest";
import { KuzuStore, SelfGraph } from "../src/index.js";
import { scanEntities, scanRelations } from "../src/maintenance.js";
import type { Props } from "../src/protocols.js";

const FACTS = {
  entities: Array.from({ length: 1201 }, (_, i) => ({ type: "Person", name: `P${String(i).padStart(4, "0")}` })),
  relations: Array.from({ length: 1100 }, (_, i) => ({
    from_entity: `person:p${String(i).padStart(4, "0")}`,
    type: "KNOWS",
    to_entity: `person:p${String(i + 1).padStart(4, "0")}`,
  })),
};

/**
 * Run each whole-namespace read, counting the statements it sends to Kuzu.
 *
 * @param graph (SelfGraph): the graph.
 * @param store (KuzuStore): its store.
 * @return (Promise<Record<string, [unknown, number]>>): each read's result and statement count.
 */
async function reads(graph: SelfGraph, store: KuzuStore): Promise<Record<string, [unknown, number]>> {
  const internal = store as unknown as { exec: (query: string, params?: Props) => Promise<unknown> };
  const execute = vi.spyOn(internal, "exec");
  const caches = (graph as unknown as { graph: { seedIndex: Map<string, unknown>; answerIndex: Map<string, unknown> } })
    .graph;
  caches.seedIndex.clear();
  caches.answerIndex.clear();
  const out: Record<string, [unknown, number]> = {};
  const steps: Array<[string, () => Promise<unknown>]> = [
    ["entities", () => scanEntities(store, graph.namespace)],
    ["relations", () => scanRelations(store, graph.namespace)],
    ["answerable", () => graph.checkAnswerable("who knows P0005")],
    ["retrieve", () => graph.retrieve("P0005", { depth: 1 })],
    ["diff", () => graph.diff("2000-01-01T00:00:00Z", "2999-01-01T00:00:00Z")],
  ];
  for (const [name, read] of steps) {
    execute.mockClear();
    const result = await read();
    out[name] = [result, execute.mock.calls.length];
  }
  execute.mockRestore();
  return out;
}

it("whole-namespace scans read kuzu once", async () => {
  const store = new KuzuStore(":memory:", { max_db_size: 1 << 30, buffer_pool_size: 256 << 20 });
  const graph = new SelfGraph(store, { resolver: "exact" });
  let streamed: Record<string, [unknown, number]>;
  let paged: Record<string, [unknown, number]>;
  try {
    await graph.insert.facts(FACTS);
    streamed = await reads(graph, store);
    const hidden = store as unknown as { iterNodes?: unknown; iterEdges?: unknown };
    hidden.iterNodes = undefined;
    hidden.iterEdges = undefined;
    paged = await reads(graph, store);
  } finally {
    await graph.close();
  }
  for (const name of Object.keys(streamed)) expect(streamed[name]![0], name).toEqual(paged[name]![0]);
  expect((streamed.entities![0] as unknown[]).length).toBe(1201);
  expect((streamed.relations![0] as unknown[]).length).toBe(1100);
  expect(streamed.entities![1]).toBe(1);
  expect(streamed.relations![1]).toBe(1);
  expect(paged.entities![1]).toBe(3);
  expect(paged.relations![1]).toBe(3);
  expect(streamed.answerable![1]).toBeLessThan(paged.answerable![1]);
  expect(streamed.diff![1]).toBeLessThan(paged.diff![1]);
});
