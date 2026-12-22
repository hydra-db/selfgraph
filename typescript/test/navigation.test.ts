import { expect, it, vi } from "vitest";

import { type NeighborsResult, NotFoundError, type PathResult, type SelfGraph, ValidationError } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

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

const reached = (result: NeighborsResult) => result.neighbors.map((n) => [n.entity.id, n.distance]);
const steps = (result: PathResult) => result.steps.map((s) => [s.relation.id, s.direction, s.entity.id]);

async function instant(): Promise<Date> {
  await new Promise((r) => setTimeout(r, 10));
  const stamp = new Date();
  await new Promise((r) => setTimeout(r, 10));
  return stamp;
}

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "nav");
  const graph = async (options = {}): Promise<SelfGraph> => {
    const g = open(options);
    await g.insert.facts(NAV_FACTS);
    return g;
  };

  it("lists neighbors by depth and direction", async () => {
    const g = await graph();
    const one = await g.neighbors("thing:a");
    expect(one.start.id).toBe("thing:a");
    expect(reached(one)).toEqual([
      ["thing:b", 1],
      ["thing:c", 1],
      ["thing:f", 1],
    ]);
    expect(one.relations.map((r) => r.id)).toEqual(["relation:ab", "relation:ac", "relation:fa", "relation:owns"]);
    expect(one.truncated).toBe(false);
    expect(reached(await g.neighbors("thing:a", { depth: 2, direction: "out" }))).toEqual([
      ["thing:b", 1],
      ["thing:c", 1],
      ["thing:d", 2],
    ]);
    expect(reached(await g.neighbors("thing:d", { depth: 3, direction: "in" }))).toEqual([
      ["thing:b", 1],
      ["thing:c", 1],
      ["thing:a", 2],
      ["thing:f", 3],
    ]);
    expect(reached(await g.neighbors("thing:e", { depth: 4, direction: "out" }))).toEqual([]);
  });

  it("reads only the requested direction and preserves self-loops", async () => {
    const g = await graph();
    await g.insert.facts({
      relations: [{ id: "relation:aa", from_entity: "thing:a", type: "LINKS", to_entity: "thing:a" }],
    });
    const reads = vi.spyOn(g.store, "matchEdges");
    for (const direction of ["out", "in", "both"] as const) {
      reads.mockClear();
      const result = await g.neighbors("thing:a", { direction });
      const anchors = reads.mock.calls.flatMap(([, opts]) =>
        (["from_in", "to_in"] as const).filter((key) => opts?.[key]?.length),
      );
      expect(anchors.sort()).toEqual(
        direction === "both" ? ["from_in", "to_in"] : [direction === "out" ? "from_in" : "to_in"],
      );
      expect(result.relations.filter((r) => r.id === "relation:aa")).toHaveLength(1);
      const past = await g.neighbors("thing:a", { direction, as_of: await instant() });
      expect(past.relations.map((r) => r.id)).toEqual(result.relations.map((r) => r.id));
    }
  });

  it("follows only the given relation types", async () => {
    const g = await graph({ schema: { relations: [{ type: "OWNS", aliases: ["HOLDS"] }, { type: "LINKS" }] } });
    const owned = await g.neighbors("thing:a", { depth: 3, types: ["owns"] });
    expect(reached(owned)).toEqual([["thing:b", 1]]);
    expect(owned.relations.map((r) => r.id)).toEqual(["relation:owns"]);
    expect(reached(await g.neighbors("thing:a", { types: ["holds"] }))).toEqual([["thing:b", 1]]);
    expect((await g.neighbors("thing:a", { depth: 3, types: ["Links", "owns"] })).neighbors).toHaveLength(5);
  });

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

  it("finds the shortest path with ties broken on the lowest ids", async () => {
    const g = await graph();
    const path = await g.findPath("thing:f", "thing:e");
    expect([path.found, path.start.id, path.end.id]).toEqual([true, "thing:f", "thing:e"]);
    expect(steps(path)).toEqual([
      ["relation:fa", "out", "thing:a"],
      ["relation:ab", "out", "thing:b"],
      ["relation:bd", "out", "thing:d"],
      ["relation:de", "out", "thing:e"],
    ]);
    const back = await g.findPath("thing:e", "thing:f");
    expect(back.steps.map((s) => s.direction)).toEqual(["in", "in", "in", "in"]);
    expect(back.steps.map((s) => s.entity.id)).toEqual(["thing:d", "thing:b", "thing:a", "thing:f"]);
    const same = await g.findPath("thing:a", "thing:a");
    expect([same.found, same.steps]).toEqual([true, []]);
  });

  it("reports no path within the bounds", async () => {
    const g = await graph();
    await g.entities.create("Island", "Thing");
    for (const result of [
      await g.findPath("thing:a", "thing:island"),
      await g.findPath("thing:e", "thing:a", { direction: "out" }),
      await g.findPath("thing:f", "thing:e", { max_depth: 3 }),
      await g.findPath("thing:f", "thing:e", { types: ["OWNS"] }),
    ]) {
      expect([result.found, result.steps]).toEqual([false, []]);
    }
    expect((await g.findPath("thing:e", "thing:f", { direction: "in" })).found).toBe(true);
  });

  it("walks the relations valid at as_of", async () => {
    const g = open({
      schema: {
        entities: [{ name: "Person" }, { name: "Company" }],
        relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }],
      },
      contradiction: "supersede",
    });
    await g.insert.facts({
      entities: [
        { type: "Person", name: "Ann" },
        { type: "Company", name: "Acme" },
        { type: "Company", name: "Globex" },
      ],
    });
    await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    const before = await instant();
    await g.relations.create("person:ann", "WORKS_AT", "company:globex");
    const after = await instant();
    expect(reached(await g.neighbors("person:ann", { as_of: before }))).toEqual([["company:acme", 1]]);
    expect(reached(await g.neighbors("person:ann", { as_of: after }))).toEqual([["company:globex", 1]]);
    expect(reached(await g.neighbors("person:ann"))).toEqual([["company:globex", 1]]);
    expect(reached(await g.neighbors("person:ann", { known_at: before }))).toEqual([["company:acme", 1]]);
    expect((await g.findPath("person:ann", "company:acme", { as_of: before })).found).toBe(true);
    expect((await g.findPath("person:ann", "company:acme", { as_of: after })).found).toBe(false);
    expect((await g.findPath("person:ann", "company:acme")).found).toBe(false);
  });

  it("rejects missing entities and never walks through a deleted one", async () => {
    const g = await graph();
    await expect(g.neighbors("thing:zed")).rejects.toThrow("Entity 'thing:zed' does not exist");
    await expect(g.findPath("thing:zed", "thing:a")).rejects.toThrow("Entity 'thing:zed' does not exist");
    await expect(g.findPath("thing:a", "thing:zed")).rejects.toThrow(NotFoundError);
    await g.entities.delete("thing:d");
    expect(reached(await g.neighbors("thing:b", { depth: 4, direction: "out" }))).toEqual([]);
    expect((await g.findPath("thing:a", "thing:e")).found).toBe(false);
    await expect(g.neighbors("thing:d")).rejects.toThrow(NotFoundError);
  });

  it("rejects endpoints created after the requested cutoff", async () => {
    const g = open();
    const alice = await g.entities.create("Alice", "Person");
    const bob = await g.entities.create("Bob", "Person");
    const carol = await g.entities.create("Carol", "Person");
    await g.relations.create(bob.id, "KNOWS", carol.id, { event_time: "1999-06-01T00:00:00Z" });
    await g.relations.create(alice.id, "KNOWS", bob.id);
    const before = "2000-01-01T00:00:00Z";
    expect(await g.entities.get(alice.id, { known_at: before })).toBeNull();
    expect(await g.entities.get(bob.id, { as_of: before })).not.toBeNull();
    for (const opts of [{ known_at: before }, { as_of: before }]) {
      await expect(g.neighbors(alice.id, opts)).rejects.toThrow(NotFoundError);
      await expect(g.neighbors(alice.id, opts)).rejects.toThrow(`Entity '${alice.id}' does not exist`);
      await expect(g.findPath(alice.id, alice.id, opts)).rejects.toThrow(NotFoundError);
      await expect(g.findPath(alice.id, alice.id, opts)).rejects.toThrow(`Entity '${alice.id}' does not exist`);
    }
    const window = { known_at: before, valid_from: "1990-01-01", valid_to: "2100-01-01" };
    await expect(g.neighbors(alice.id, window)).rejects.toThrow(`Entity '${alice.id}' does not exist`);
    await expect(g.findPath(alice.id, bob.id, { as_of: before })).rejects.toThrow(NotFoundError);
    await expect(g.findPath(alice.id, bob.id, { as_of: before })).rejects.toThrow(
      `Entity '${alice.id}' does not exist`,
    );
    await expect(g.findPath(bob.id, alice.id, { as_of: before })).rejects.toThrow(NotFoundError);
    await expect(g.findPath(bob.id, alice.id, { as_of: before })).rejects.toThrow(
      `Entity '${alice.id}' does not exist`,
    );
    const near = await g.neighbors(bob.id, { as_of: before });
    expect(near.start.id).toBe(bob.id);
    expect(near.neighbors.map((n) => n.entity.id)).toEqual([carol.id]);
    const sameAtCutoff = await g.findPath(bob.id, bob.id, { as_of: before });
    expect(sameAtCutoff.found).toBe(true);
    expect(sameAtCutoff.steps).toEqual([]);
    const histPath = await g.findPath(bob.id, carol.id, { as_of: before });
    expect(histPath.found).toBe(true);
    expect(histPath.steps.map((s) => s.entity.id)).toEqual([carol.id]);
    expect((await g.neighbors(alice.id)).start.id).toBe(alice.id);
    const zeroHop = await g.findPath(alice.id, alice.id);
    expect(zeroHop.found).toBe(true);
    expect(zeroHop.start.id).toBe(alice.id);
    expect(zeroHop.end.id).toBe(alice.id);
    const currentPath = await g.findPath(alice.id, bob.id);
    expect(currentPath.found).toBe(true);
    expect(currentPath.steps.map((s) => s.entity.id)).toEqual([bob.id]);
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
