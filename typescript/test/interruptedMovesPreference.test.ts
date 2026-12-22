import { expect, it } from "vitest";

import { preferenceId, type SelfGraph } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";
import { ACME, ADA, cutAt, WIDGETS } from "./interruptedMoves.js";

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "moves");
  it.each([undefined, "preference:vendor"])(
    "keeps a retired preference through a merge and an unmerge cut at any write (%s)",
    async (id) => {
      const retired = async (): Promise<SelfGraph> => {
        const g = open();
        const companies = ["Acme", "Acme Widgets"].map((name) => ({ type: "Company", name }));
        await g.insert.facts({ entities: [...companies, { type: "Person", name: "Ada" }] });
        const pref = { subject_entity: ADA, key: "vendor", value_entity: WIDGETS, about_entity: WIDGETS };
        await g.insert.facts({ preferences: [id ? { ...pref, id } : pref] }, { source_id: "s1" });
        await g.sources.retire("s1");
        return g;
      };
      const merge = async (g: SelfGraph) => (await g.entities.merge(ACME, WIDGETS)).merges[0]!.id;
      const history = async (g: SelfGraph, value: string) =>
        (await g.preferences.versions(id ?? preferenceId(ADA, "preference", "vendor", value))).map((p) => [
          p.value_entity,
          p.about_entity,
          p.is_current,
        ]);
      const g = await retired();
      const merging = cutAt(g, 0);
      const mid = await merge(g);
      merging.restore();
      expect(await history(g, ACME)).toEqual([[ACME, ACME, false]]);
      const undoing = cutAt(g, 0);
      await g.entities.unmerge(mid);
      undoing.restore();
      expect(await history(g, WIDGETS)).toEqual([[WIDGETS, WIDGETS, false]]);
      for (let k = 1; k <= merging.count; k++) {
        const cut = await retired();
        const counted = cutAt(cut, k);
        await expect(merge(cut)).rejects.toThrow("connection lost");
        counted.restore();
        if ((await cut.entities.get(WIDGETS)) !== null) await merge(cut);
        expect([k, await history(cut, ACME)]).toEqual([k, [[ACME, ACME, false]]]);
      }
      for (let k = 1; k <= undoing.count; k++) {
        const cut = await retired();
        const made = await merge(cut);
        const counted = cutAt(cut, k);
        await expect(cut.entities.unmerge(made)).rejects.toThrow("connection lost");
        counted.restore();
        await cut.entities.unmerge(made).catch((e: unknown) => expect(e).toMatchObject({ code: "merge_reverted" }));
        expect([k, await history(cut, WIDGETS)]).toEqual([k, [[WIDGETS, WIDGETS, false]]]);
      }
    },
    600_000,
  );
}

await forEachStore("interrupted moves of preferences", suite);
