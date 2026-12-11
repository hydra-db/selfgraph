import { expect, it, vi } from "vitest";
import type { Entity, FactsInput, SelfGraph } from "../src/index.js";
import { comparePy } from "../src/internal/py.js";
import { L_EVIDENCE } from "../src/labels.js";
import * as ops from "../src/ops.js";
import { live } from "../src/retrieval.js";
import { forEachStore, freshGraphs } from "./helpers.js";

const WORDS = ["alpha", "beta", "gamma", "delta"];

function rng(seed: number): () => number {
  let state = seed + 1;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

function pick<T>(next: () => number, items: readonly T[]): T {
  return items[Math.floor(next() * items.length)]!;
}

function sample<T>(next: () => number, items: readonly T[], n: number): T[] {
  const pool = [...items];
  const out: T[] = [];
  while (out.length < n && pool.length) out.push(pool.splice(Math.floor(next() * pool.length), 1)[0]!);
  return out;
}

async function retiredGraph(g: SelfGraph, next: () => number): Promise<Entity[]> {
  const entities = new Map<string, Entity>();
  for (let doc = 0; doc < 4; doc++) {
    const count = 15 + Math.floor(next() * 16);
    const names = Array.from({ length: count }, (_, i) => `${pick(next, WORDS)} ${pick(next, WORDS)} d${doc} n${i}`);
    const ids = names.map((name) => `topic:${name.replaceAll(" ", "-")}`);
    const relations = ids
      .slice(1)
      .flatMap((b, i) => (next() < 0.2 ? [{ from_entity: ids[i]!, type: "REL", to_entity: b }] : []));
    const facts = { entities: names.map((name) => ({ type: "Topic", name })), relations } as FactsInput;
    const result = await g.insert.text("alpha beta notes", { source_id: `d${doc}`, facts });
    for (const entity of result.entities) entities.set(entity.id, entity);
    if (next() < 0.75) {
      const kept = sample(next, names, Math.floor(next() * 5)).map((name) => ({ type: "Topic", name }));
      await g.insert.text("alpha", { source_id: `d${doc}`, replace_source: true, facts: { entities: kept } });
    }
  }
  return [...entities.values()];
}

function ranked(scored: Array<[Entity, number]>): Array<[Entity, number]> {
  return [...scored].sort(
    (a, b) => b[1] - a[1] || (b[0].relevance ?? 0) - (a[0].relevance ?? 0) || comparePy(a[0].id, b[0].id),
  );
}

async function oldLive(g: SelfGraph, scored: Array<[Entity, number]>, k: number): Promise<Array<[Entity, number]>> {
  const retired = await ops.retiredEntities(
    g.store,
    g.namespace,
    scored.map(([e]) => e.id),
  );
  return ranked(scored.filter(([e]) => !retired.has(e.id))).slice(0, k);
}

function pairs(found: Array<[Entity, number]>): Array<[string, number]> {
  return found.map(([e, s]) => [e.id, s]);
}

await forEachStore("live seeds", (spec) => {
  const open = freshGraphs(spec, "live");

  for (const seed of [0, 1, 2]) {
    it(`keeps the same top k as judging every scored entity (seed ${seed})`, async () => {
      const g = open();
      const next = rng(seed);
      const entities = await retiredGraph(g, next);
      const retired = await ops.retiredEntities(
        g.store,
        g.namespace,
        entities.map((e) => e.id),
      );
      expect(retired.size).toBeGreaterThan(20);
      for (let round = 0; round < 12; round++) {
        const chosen = sample(next, entities, Math.floor(next() * (entities.length + 1)));
        const scored = chosen.map((e): [Entity, number] => [e, 1 + Math.floor(next() * 4)]);
        for (const k of [0, 1, 2, 5, 17, scored.length, scored.length + 3]) {
          expect(pairs(await live(g.store, g.namespace, [...scored], null, k))).toEqual(
            pairs(await oldLive(g, scored, k)),
          );
        }
      }
    });
  }

  it("judges only the leading window when it has k survivors", async () => {
    const g = open();
    const facts = { entities: Array.from({ length: 200 }, (_, i) => ({ type: "Topic", name: `alpha n${i}` })) };
    const { entities } = await g.insert.facts(facts);
    const scored = entities.map((e, i): [Entity, number] => [e, i]);
    const reads = vi.spyOn(g.store, "matchNodes");
    const found = await live(g.store, g.namespace, [...scored], null, 2);
    expect(pairs(found)).toEqual(pairs(ranked(scored).slice(0, 2)));
    const judged = reads.mock.calls
      .filter(([, label]) => label === L_EVIDENCE)
      .flatMap(([, , options]) => (options?.any_of?.target_id as string[] | undefined) ?? []);
    expect(new Set(judged).size).toBe(18);
  });
});
