import { describe, expect, it } from "vitest";
import { live, PY, py } from "./conformance/helpers.js";
import { cutDecisionDeletes, cutDecisionUpdates, cutSourceRestore } from "./conformance/ts_side.js";
import { tempKuzu } from "./helpers.js";

describe.skipIf(!PY)("cross-language conformance with the Python SDK", () => {
  it.skipIf(!live.get("kuzu"))(
    "keeps the steps of a decision update cut off at any write in both languages",
    async () => {
      const result = await cutDecisionUpdates(tempKuzu("selfgraph-conf-cut-"));
      for (const run of Object.values(result)) {
        expect(run.whole.rationale).toBe("new");
        expect(run.failed_cuts).toEqual([]);
      }
      expect(py("kuzu_cut_update", "-", "-")).toEqual(result);
    },
    180_000,
  );

  it.skipIf(!live.get("kuzu"))(
    "leaves no decision behind when a delete is cut off at any write in both languages",
    async () => {
      const result = await cutDecisionDeletes(tempKuzu("selfgraph-conf-cut-"));
      for (const run of Object.values(result)) {
        expect(run.whole.decisions).toEqual([]);
        expect(run.whole.step_nodes).toEqual([]);
        expect(run.failed_cuts).toEqual([]);
      }
      expect(py("kuzu_cut_delete", "-", "-")).toEqual(result);
    },
    180_000,
  );

  it.skipIf(!live.get("kuzu"))(
    "restores displaced max_count relations when retire or replace_source is retried after createEdges fails on restore",
    async () => {
      const result = await cutSourceRestore(tempKuzu("selfgraph-conf-cut-"));
      for (const [mode, run] of Object.entries(result)) {
        expect(run.whole).toEqual({
          current: ["company:acme"],
          globex_current: false,
          doc2_current: mode === "replace",
        });
        expect(run.restore_ok).toBe(true);
        expect(run.failed_cuts).toEqual([]);
      }
      expect(py("kuzu_cut_source_restore", "-", "-")).toEqual(result);
    },
    180_000,
  );
});
