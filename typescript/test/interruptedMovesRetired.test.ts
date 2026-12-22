import { it } from "vitest";

import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";
import { ACME, checkRetiredRelation, GLOBEX } from "./interruptedMoves.js";

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "moves");
  it.each([
    [GLOBEX, false],
    [ACME, false],
  ])(
    "keeps a retired relation through a merge and an unmerge cut at any write (%s, stated again since: %s)",
    (to, again) => checkRetiredRelation(open, to, again),
    600_000,
  );
}

await forEachStore("interrupted moves of retired relations", suite);
