import { setTimeout } from "node:timers/promises";
import { SelfGraph, SQLiteStore } from "@hydradb/selfgraph";

const graph = new SelfGraph(new SQLiteStore(":memory:"));
try {
  await graph.entities.create("Ann", "Person", { id: "person:ann" });
  await graph.entities.create("Acme", "Company", { id: "company:acme" });

  const original = await graph.relations.create("person:ann", "WORKS_AT", "company:acme", {
    properties: { role: "Developer" },
    event_time: "2025-01-01",
  });
  await setTimeout(2);
  await graph.relations.update(original.id, { set_properties: { role: "Engineer" } });

  const now = await graph.retrieve("Ann", { as_of: "2025-06-01" });
  const then = await graph.retrieve("Ann", { as_of: "2025-06-01", known_at: original.created_at });
  console.log("Corrected role:", now.subgraph.relations[0].properties.role);
  console.log("Role as first recorded:", then.subgraph.relations[0].properties.role);
} finally {
  await graph.close();
}
