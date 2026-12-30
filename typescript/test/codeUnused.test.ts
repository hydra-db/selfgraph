import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { available } from "../src/code/parse.js";
import { forEachStore, freshGraphs, type StoreSpec, tempDir } from "./helpers.js";

const PYTHON = available("python");

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "unused");
  it.runIf(PYTHON)("hides no unresolved call behind a resolved one of another name on its line", async () => {
    const root = tempDir("sg-unused-alias-");
    writeFileSync(join(root, "a.py"), "from b import save as alias\n\n\ndef go(o):\n    alias(); o.save(); o.save()\n");
    writeFileSync(join(root, "b.py"), "def save():\n    pass\n\n\nclass Store:\n    def save(self):\n        pass\n");
    const g = open();
    await g.code.index(root);
    expect((await g.code.unused()).unused.map((u) => [u.entity.id, u.unresolved_calls])).toEqual([
      ["function:a.py:go", 0],
      ["method:b.py:store.save", 2],
    ]);
    writeFileSync(join(root, "a.py"), "from b import Store\n\n\ndef go(o: Store):\n    o.save(); o.save()\n");
    await g.code.index(root);
    expect((await g.code.unused()).unused.map((u) => [u.entity.id, u.unresolved_calls])).toEqual([
      ["function:a.py:go", 0],
      ["function:b.py:save", 0],
    ]);
  });
}

await forEachStore("code unused", suite);
