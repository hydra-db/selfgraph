import { expect, it } from "vitest";
import { type NeighborsResult, type SelfGraph, ValidationError } from "../src/index.js";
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

  it("validates its arguments", async () => {
    const g = await graph();
    for (const [call, message] of [
      [() => g.neighbors("thing:a", { depth: 0 }), "depth must be between 1 and 4, got 0"],
      [() => g.neighbors("thing:a", { depth: true as never }), "depth must be an integer"],
      [() => g.neighbors("thing:a", { direction: "up" as never }), "direction must be one of out, in, both, got 'up'"],
      [() => g.neighbors("thing:a", { types: "LINKS" as never }), "types must be a list of strings"],
      [() => g.neighbors("thing:a", { types: [] }), "types must name at least one relation type"],
      [() => g.neighbors("thing:a", { limit: 0 }), "limit must be >= 1, got 0"],
      [() => g.neighbors("thing:a", { hops: 2 } as never), "unknown option 'hops' for neighbors"],
      [() => g.neighbors("a"), "entity id must be 'type:name'"],
      [() => g.findPath("thing:a", "thing:b", { max_depth: 5 }), "max_depth must be between 1 and 4, got 5"],
      [() => g.findPath("thing:a", "thing:b", { as_of: "soon" }), "invalid as_of"],
      [() => g.checkAnswerable("q", { depth: 5 }), "depth must be between 1 and 4, got 5"],
      [() => g.checkAnswerable("q", { depth: 0 }), "depth must be between 1 and 4, got 0"],
      [
        () => g.checkAnswerable("q", { terms: Array.from({ length: 1001 }, (_, i) => `t${i}`) }),
        "terms must name at most 1000 phrases, got 1001",
      ],
      [
        () => g.checkAnswerable("q", { terms: ["x".repeat(501)] }),
        "a term is too long (501 characters); keep terms at most 500 characters",
      ],
    ] as const) {
      await expect(call()).rejects.toThrow(ValidationError);
      await expect(call()).rejects.toThrow(message);
    }
    expect((await g.checkAnswerable("q", { terms: ["🚀".repeat(500)] })).missing).toEqual(["🚀".repeat(500)]);
    await expect(g.checkAnswerable("q", { terms: ["🚀".repeat(501)] })).rejects.toThrow(
      "a term is too long (501 characters); keep terms at most 500 characters",
    );
  });
}

await forEachStore("neighbors and find_path", suite);
