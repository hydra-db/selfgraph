import { expect, it } from "vitest";

import { ConflictError, type SelfGraph } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";
import { cutAt, moveGraph, OPS, state } from "./interruptedMoves.js";

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "moves");
  const graph = (): Promise<SelfGraph> => moveGraph(open());

  it.each(Object.keys(OPS).sort())(
    "finishes a %s cut off at any write when it runs again",
    async (op) => {
      const g = await graph();
      const writes = cutAt(g, 0);
      await OPS[op]!(g);
      writes.restore();
      const want = await state(g);
      for (let k = 1; k <= writes.count; k++) {
        const cut = await graph();
        const counted = cutAt(cut, k);
        if (spec.name !== "hydradb") {
          await expect(OPS[op]!(cut)).rejects.toThrow("connection lost");
          counted.restore();
        } else {
          const outcome = await OPS[op]!(cut).then(
            () => null,
            (exc: unknown) => exc,
          );
          counted.restore();
          if (outcome === null && counted.count < k) {
            expect([k, await state(cut)]).toEqual([k, want]);
            continue;
          }
          expect(outcome).toBeInstanceOf(Error);
          expect((outcome as Error).message).toContain("connection lost");
        }
        await OPS[op]!(cut);
        expect([k, await state(cut)]).toEqual([k, want]);
      }
    },
    600_000,
  );

  it("finishes a cut off retype while an identical entity it did not write conflicts", async () => {
    const people = async (): Promise<SelfGraph> => {
      const g = open();
      const names: [string, string][] = [
        ["Person", "Ann"],
        ["Employee", "Ann"],
        ["Person", "Bo"],
      ];
      await g.insert.facts({ entities: names.map(([type, name]) => ({ type, name })) });
      return g;
    };
    const probe = await people();
    const writes = cutAt(probe, 0);
    await probe.entities.retype("person:bo", "Employee");
    writes.restore();
    if (writes.count < 3) return;
    const g = await people();
    const counted = cutAt(g, 3);
    if (spec.name !== "hydradb") {
      await expect(g.entities.retype("person:bo", "Employee")).rejects.toThrow("connection lost");
      counted.restore();
    } else {
      const outcome = await g.entities.retype("person:bo", "Employee").then(
        () => null,
        (exc: unknown) => exc,
      );
      counted.restore();
      if (outcome === null && counted.count < 3) return;
      expect((outcome as Error).message).toContain("connection lost");
    }
    expect((await g.entities.retype("person:bo", "Employee")).old_id).toBe("person:bo");
    await expect(g.entities.retype("person:ann", "Employee")).rejects.toThrow(ConflictError);
    expect(await g.entities.get("person:ann")).not.toBeNull();
  });
}

await forEachStore("interrupted moves", suite);
