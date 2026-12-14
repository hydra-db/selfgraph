import { SelfGraph, SQLiteStore } from "@hydradb/selfgraph";

const graph = new SelfGraph(new SQLiteStore(":memory:"), { resolver: "default" });
try {
  await graph.insert.facts({ entities: [{ type: "Person", name: "Ann Lee", aliases: ["Annie"] }] });
  const result = await graph.insert.facts({ entities: [{ type: "Person", name: "Annie" }] });

  for (const merge of result.merges) {
    console.log(`${merge.absorbed_id} merged into ${merge.survivor_id} by ${merge.reason}`);
  }
} finally {
  await graph.close();
}
