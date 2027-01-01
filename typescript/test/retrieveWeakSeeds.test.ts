import { expect, it } from "vitest";

import type { SelfGraph, SelfGraphOptions } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const chain = ["Quartz", "Routekeeper", "Dockside", "Ashgrove"];
const note = { note: "the message bus that every site shares with the rest of the company" };
const needs = [
  ["routekeeper", "quartz"],
  ["dockside", "routekeeper"],
  ["ashgrove", "dockside"],
  ["tidyverse", "r"],
  ["dplyr", "tidyverse"],
  ["berth", "harbor"],
  ["crane", "berth"],
];

const facts = () => {
  const names = [...chain, "Tidyverse", "Dplyr", "Berth", "Crane"];
  const entities: Array<{ type: string; name: string; properties?: Record<string, string> }> = [
    ...names.map((name) => ({ type: "Thing", name })),
    ...["Harbor", "R"].map((name) => ({ type: "Thing", name, properties: note })),
  ];
  const relations = needs.map(([a, b]) => ({ from_entity: `thing:${a}`, type: "NEEDS", to_entity: `thing:${b}` }));
  for (let i = 0; i < 8; i++) {
    entities.push({ type: "Thing", name: `Report ${i} of an outage` });
    for (let j = 0; j < 3; j++) {
      entities.push({ type: "Thing", name: `Item ${i} ${j}` });
      const report = `thing:report-${i}-of-an-outage`;
      relations.push({ from_entity: report, type: "LISTS", to_entity: `thing:item-${i}-${j}` });
    }
  }
  return { entities, relations };
};

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "weak_seeds");
  const graph = async (options: SelfGraphOptions = {}): Promise<SelfGraph> => {
    const g = open(options);
    await g.insert.facts(facts());
    return g;
  };
  const collected = async (g: SelfGraph, query: string, maxNodes: number): Promise<string[]> =>
    (await g.retrieve(query, { max_nodes: maxNodes })).subgraph.entities.map((e) => e.id);

  it("reaches the named entity within the context budget before weak seeds", async () => {
    const g = await graph();
    const lines = (await g.retrieve("Quartz outage", { budget_tokens: 60 })).context.split("\n");
    expect(lines.slice(0, 3).map((line) => line.split(" | ")[1])).toEqual([
      "Routekeeper -[NEEDS]-> Quartz",
      "Dockside -[NEEDS]-> Routekeeper",
      "Ashgrove -[NEEDS]-> Dockside",
    ]);
  });

  it("walks every named entity before weak seeds", async () => {
    const g = await graph();
    const found = await collected(g, "Is the Quartz outage hitting Harbor or R?", 10);
    expect(found).toEqual(expect.arrayContaining(["thing:ashgrove", "thing:crane", "thing:dplyr"]));
  });
}

await forEachStore("weak seeds", suite);
