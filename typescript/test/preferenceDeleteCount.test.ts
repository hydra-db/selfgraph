import { expect, it } from "vitest";

import { forEachStore, freshGraphs, type StoreSpec, storeTimeout } from "./helpers.js";
import { AUTHORED, checkDeleteCounts, poolGraph, SHAPES } from "./preferenceDeleteCount.js";

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "pc");

  it.each(["distinct", "subject_is_value", "subject_is_about"])(
    "counts %s preference versions the same in every delete order and in prune",
    (name) => checkDeleteCounts(open, name),
    storeTimeout(spec.name),
  );

  it("counts user updates but not the about cleanup", async () => {
    const first = await poolGraph(open, SHAPES.distinct!);
    expect((await first.g.entities.delete("kind2:c")).deleted_preference_versions).toBe(0);
    await first.g.preferences.update(first.pid, { strength: 0.9 });
    expect((await first.g.entities.delete("kind1:b")).deleted_preference_versions).toBe(AUTHORED + 1);
    expect(await first.g.preferences.get(first.pid)).toBeNull();
    const cleared = await poolGraph(open, SHAPES.distinct!);
    await cleared.g.preferences.update(cleared.pid, { clear: ["about_entity"] });
    expect((await cleared.g.entities.delete("kind1:b")).deleted_preference_versions).toBe(AUTHORED + 1);
    expect(await cleared.g.preferences.get(cleared.pid)).toBeNull();
  });

  it("does not count the about cleanup when the preference is deleted by id", async () => {
    const { g, pid } = await poolGraph(open, SHAPES.distinct!);
    await g.entities.delete("kind2:c");
    expect(await g.preferences.versions(pid)).toHaveLength(AUTHORED + 1);
    expect((await g.preferences.delete(pid)).deleted_preference_versions).toBe(AUTHORED);
    expect(await g.preferences.get(pid)).toBeNull();
  });
}

await forEachStore("preference delete counts", suite);
