import { expect, it } from "vitest";
import type { NeighborsResult, SelfGraph } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const reached = (result: NeighborsResult) => result.neighbors.map((n) => [n.entity.id, n.distance]);

const LINKS = ["ab", "ac", "bd", "cd", "de", "fa"];

const NAV_FACTS = {
  entities: [..."abcdef"].map((name) => ({ type: "Thing", name })),
  relations: [
    ...LINKS.map((pair) => ({
      id: `relation:${pair}`,
      from_entity: `thing:${pair[0]}`,
      type: "LINKS",
      to_entity: `thing:${pair[1]}`,
    })),
    { id: "relation:owns", from_entity: "thing:a", type: "OWNS", to_entity: "thing:b" },
  ],
};

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "nav");
  const graph = async (options = {}): Promise<SelfGraph> => {
    const g = open(options);
    await g.insert.facts(NAV_FACTS);
    return g;
  };

  it("keeps the nearest entities up to limit and reports truncation", async () => {
    const g = await graph();
    const cut = await g.neighbors("thing:a", { depth: 4, limit: 3 });
    expect(reached(cut)).toEqual([
      ["thing:b", 1],
      ["thing:c", 1],
      ["thing:f", 1],
    ]);
    expect(cut.truncated).toBe(true);
    expect(cut.relations.some((r) => r.from_entity === "thing:d" || r.to_entity === "thing:d")).toBe(false);
    const whole = await g.neighbors("thing:a", { depth: 4, limit: 5 });
    expect(whole.neighbors.map((n) => n.entity.id)).toEqual(["thing:b", "thing:c", "thing:f", "thing:d", "thing:e"]);
    expect(whole.truncated).toBe(false);
  });
}

await forEachStore("neighbors and find_path", suite);
