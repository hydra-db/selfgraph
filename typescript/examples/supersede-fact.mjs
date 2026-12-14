import { SelfGraph, SQLiteStore } from "@hydradb/selfgraph";

const schema = {
  entities: [{ name: "Person" }, { name: "Company" }],
  relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 }, to: { types: ["Company"] } }],
};
const graph = new SelfGraph(new SQLiteStore(":memory:"), { schema, contradiction: "supersede" });
try {
  await graph.entities.create("Ann", "Person", { id: "person:ann" });
  await graph.entities.create("Acme", "Company", { id: "company:acme" });
  await graph.entities.create("Globex", "Company", { id: "company:globex" });

  await graph.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: "2024-01-01" });
  await graph.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: "2025-01-01" });

  const current = await graph.retrieve("Ann");
  const past = await graph.retrieve("Ann", { as_of: "2024-06-01" });
  console.log("Current employer:", current.subgraph.relations[0].to_entity);
  console.log("Employer in June 2024:", past.subgraph.relations[0].to_entity);
} finally {
  await graph.close();
}
