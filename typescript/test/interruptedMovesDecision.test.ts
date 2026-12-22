import { expect, it } from "vitest";

import type { SelfGraph } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";
import { ACME, cutAt, GLOBEX, sorted, WIDGETS } from "./interruptedMoves.js";

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "moves");
  it.each([{ id: "decision:pick" }, {}])(
    "keeps the decision steps when an unmerge cut off at any write runs again (%o)",
    async (explicit) => {
      const picked = async (): Promise<[SelfGraph, string]> => {
        const g = open();
        for (const name of ["Acme", "Acme Widgets", "Globex"]) await g.entities.create(name, "Company");
        const rel = await g.relations.create(WIDGETS, "PARTNER_OF", GLOBEX);
        await g.decisions.create("Pick", { steps: [rel.id], actor_entity: WIDGETS, ...explicit });
        return [g, (await g.entities.merge(ACME, WIDGETS)).merges[0]!.id];
      };
      const picks = async (g: SelfGraph) => {
        const steps = await g.store.matchNodes(g.namespace, "DecisionStep");
        const decisions = (await g.decisions.list()).items.map((d) => [d.id, d.steps.map((s) => s.relation_id)]);
        return [sorted(decisions), steps.map((n) => n.id as string).sort()];
      };
      const [g, mid] = await picked();
      const undoing = cutAt(g, 0);
      await g.entities.unmerge(mid);
      undoing.restore();
      const whole = await picks(g);
      expect((whole[0] as unknown[][])[0]![1]).toHaveLength(1);
      for (let k = 1; k <= undoing.count; k++) {
        const [cut, made] = await picked();
        const counted = cutAt(cut, k);
        await expect(cut.entities.unmerge(made)).rejects.toThrow("connection lost");
        counted.restore();
        await cut.entities.unmerge(made).catch((e: unknown) => expect(e).toMatchObject({ code: "merge_reverted" }));
        expect([k, await picks(cut)]).toEqual([k, whole]);
      }
    },
    600_000,
  );
}

await forEachStore("interrupted moves of decisions", suite);
