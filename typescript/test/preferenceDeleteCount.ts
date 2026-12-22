import { expect } from "vitest";

import { NotFoundError, type SelfGraph } from "../src/index.js";

const POOL = ["kind0:a", "kind1:b", "kind2:c"];
export const SHAPES: Record<string, [number, number, number | null]> = {
  distinct: [0, 1, 2],
  subject_is_value: [0, 0, 1],
  subject_is_about: [0, 1, 0],
  value_is_about: [0, 1, 1],
  no_about: [0, 1, null],
};
const SUBSETS = [[0], [1], [2], [0, 1], [0, 2], [1, 2], [0, 1, 2]];
export const AUTHORED = 2;
const later = () => new Date(Date.now() + 30_000);

const permutations = (items: number[]): number[][] =>
  items.length <= 1
    ? [items]
    : items.flatMap((item, i) =>
        permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
      );

/**
 * Make a graph with three pool entities, a preference among them in the given shape updated once, and a bystander preference.
 *
 * @param open (() => SelfGraph): opens a fresh graph.
 * @param shape ([number, number, number | null]): pool indexes of the subject, value and about entity.
 * @return (Promise<{ g: SelfGraph; pid: string; bystander: string }>): the graph, the preference id and the bystander id.
 */
export async function poolGraph(
  open: () => SelfGraph,
  shape: [number, number, number | null],
): Promise<{ g: SelfGraph; pid: string; bystander: string }> {
  const g = open();
  for (const [i, eid] of POOL.entries()) await g.entities.create(`E${i}`, `Kind${i}`, { id: eid });
  await g.entities.create("Keep", "Person", { id: "person:keep" });
  const [subject, value, about] = shape;
  const pref = await g.preferences.create(POOL[subject]!, "likes", POOL[value]!, {
    about_entity: about === null ? undefined : POOL[about],
    strength: 0.2,
  });
  await g.preferences.update(pref.id, { strength: 0.4 });
  const bystander = await g.preferences.create("person:keep", "likes", "person:keep");
  return { g, pid: pref.id, bystander: bystander.id };
}

/**
 * Check what is left of the preference and the bystander after some pool entities are deleted.
 *
 * @param g (SelfGraph): the graph.
 * @param pid (string): the preference id.
 * @param bystander (string): the bystander preference id.
 * @param shape ([number, number, number | null]): pool indexes of the subject, value and about entity.
 * @param gone (number[]): pool indexes that were deleted.
 * @return (Promise<void>): resolves once checked.
 */
async function expectState(
  g: SelfGraph,
  pid: string,
  bystander: string,
  shape: [number, number, number | null],
  gone: number[],
): Promise<void> {
  const [subject, value, about] = shape;
  expect(await g.preferences.get(bystander)).not.toBeNull();
  expect(await g.preferences.versions(bystander)).toHaveLength(1);
  if (gone.includes(subject) || gone.includes(value)) {
    expect(await g.preferences.get(pid)).toBeNull();
    await expect(g.preferences.versions(pid)).rejects.toBeInstanceOf(NotFoundError);
    return;
  }
  const dropped = about !== null && gone.includes(about);
  expect((await g.preferences.get(pid))!.about_entity).toBe(dropped || about === null ? null : POOL[about]);
  expect(await g.preferences.versions(pid)).toHaveLength(AUTHORED + (dropped ? 1 : 0));
}

/**
 * Check that deleting every subset of a preference's entities, in every order and through prune, counts its versions the same way.
 *
 * @param open (() => SelfGraph): opens a fresh graph.
 * @param name (string): the preference shape, a key of SHAPES.
 * @return (Promise<void>): resolves once every subset has been checked.
 */
export async function checkDeleteCounts(open: () => SelfGraph, name: string): Promise<void> {
  const shape = SHAPES[name]!;
  for (const gone of SUBSETS) {
    const [subject, value] = shape;
    const count = gone.includes(subject) || gone.includes(value) ? AUTHORED : 0;
    for (const order of permutations(gone)) {
      const { g, pid, bystander } = await poolGraph(open, shape);
      let total = 0;
      for (const i of order) total += (await g.entities.delete(POOL[i]!)).deleted_preference_versions;
      expect(total, `${name} ${order.join("")}`).toBe(count);
      await expectState(g, pid, bystander, shape, gone);
    }
    const { g, pid, bystander } = await poolGraph(open, shape);
    const done = await g.maintenance.prune({
      older_than: later(),
      types: gone.map((i) => `Kind${i}`),
      dry_run: false,
    });
    expect(done.entity_ids, `${name} ${gone.join("")}`).toEqual(gone.map((i) => POOL[i]!).sort());
    expect(done.deleted!.deleted_preference_versions, `${name} ${gone.join("")}`).toBe(count);
    await expectState(g, pid, bystander, shape, gone);
  }
}
