import { SelfGraph, SQLiteStore } from "@hydradb/selfgraph";

const graph = new SelfGraph(new SQLiteStore(":memory:"), { llm: { provider: "openai", model: "gpt-4o-mini" } });
try {
  await graph.insert.text("Acme acquired Beta Corp in 2021. Jane Doe led the deal.", { source_id: "press-release" });
  const result = await graph.retrieve("who led the Acme acquisition", { strategy: "bfs", depth: 3 });
  console.log(result.context);
} finally {
  await graph.close();
}
