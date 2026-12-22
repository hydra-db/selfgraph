import { it } from "vitest";

import { forEachStore, freshGraphs, type StoreSpec, storeTimeout } from "./helpers.js";
import { checkDeleteCounts } from "./preferenceDeleteCount.js";

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "pc");

  it.each(["value_is_about", "no_about"])(
    "counts %s preference versions the same in every delete order and in prune",
    (name) => checkDeleteCounts(open, name),
    storeTimeout(spec.name),
  );
}

await forEachStore("preference delete counts with the value as about or no about", suite);
