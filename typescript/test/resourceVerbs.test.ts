import { expect, it } from "vitest";
import { forEachStore, freshGraphs } from "./helpers.js";

await forEachStore("resource verbs", (spec) => {
  const open = freshGraphs(spec, "resource-verbs");
  it("uses shared update and clear behavior", async () => {
    const graph = open();
    await graph.entities.create("Ada", "Person");
    await graph.entities.create("Engine", "Machine");
    const relation = await graph.relations.create("person:ada", "WORKED_ON", "machine:engine");
    const pref = await graph.preferences.create("person:ada", "choice", "machine:engine", { strength: 0.5 });
    const decision = await graph.decisions.create("Pick", { summary: "kept" });
    const kept = [
      (await graph.preferences.update(pref.id, { strength: null, properties: { x: 1 } })).strength,
      (await graph.relations.update(relation.id, { event_time: null, set_properties: { x: 1 } })).properties.x,
      (await graph.decisions.update(decision.id, { summary: null, title: "Picked" })).summary,
    ];
    const cleared = [
      (await graph.preferences.update(pref.id, { clear: ["strength"] })).strength,
      (await graph.relations.update(relation.id, { clear: ["x"] })).properties.x ?? null,
      (await graph.decisions.update(decision.id, { clear: ["summary"] })).summary,
    ];
    expect(kept).toEqual([0.5, 1, "kept"]);
    expect(cleared).toEqual([null, null, null]);
    await graph.relations.update(relation.id, { set_properties: { a: 1, b: 2 } });
    const changed = await graph.relations.update(relation.id, { clear: ["a"], remove_properties: ["b"] });
    expect(changed.properties).not.toHaveProperty("a");
    expect(changed.properties).not.toHaveProperty("b");
    const batch = await graph.relations.updateMany([{ id: relation.id, clear: ["x"] }]);
    expect(batch[0]!.properties).not.toHaveProperty("x");
  });
});
