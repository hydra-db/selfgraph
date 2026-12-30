import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { available } from "../src/code/parse.js";
import { KuzuStore, type Relation, type SelfGraph } from "../src/index.js";
import { freshGraphs, KUZU_SPEC, type StoreSpec, tempDir, tempKuzu } from "./helpers.js";

const SELF_COPY =
  "function helper(): void {}\n\n" +
  "export function use(): void {\n  let callback = helper;\n  callback = callback;\n  callback();\n}\n";

async function relations(g: SelfGraph): Promise<Relation[]> {
  const out: Relation[] = [];
  for await (const r of g.relations.iterate()) out.push(r);
  return out;
}

async function resolved(g: SelfGraph): Promise<string[]> {
  return (await relations(g))
    .filter((r) => "resolution" in r.properties)
    .map((r) => [r.type, r.from_entity, r.to_entity, r.properties.resolution].join(" "));
}

function ownKuzu(): StoreSpec {
  const path = tempKuzu("sg-code-resolve-");
  return { ...KUZU_SPEC, make: () => new KuzuStore(path, { buffer_pool_size: 128 << 20 }) };
}

describe.skipIf(!available("python") || !available("typescript"))("code call resolution in scope", () => {
  const open = freshGraphs(ownKuzu(), "code_scope");
  const selfcopy = tempDir("sg-code-self-copy-");

  it("skips a same-named sibling for a stdlib import and calls a bare decorator", async () => {
    const stdlib = tempDir("sg-code-stdlib-");
    const files: Record<string, string> = {
      "pk/__init__.py": "",
      "pk/json.py": "def dumps(x):\n    return x\n",
      "pk/imp.py": "def reload(x):\n    return x\n",
      "pk/helpers.py": "def dumps(x):\n    return x\n",
      "pk/a.py":
        "import json\nimport imp\nimport helpers\n\n\ndef only_stdlib():\n    return json.dumps({}), helpers.dumps(1)\n",
      "decorators.py": "def logged(f):\n    return f\n\n\ndef deco_arg(n):\n    return n\n",
      "tasks.py":
        "from decorators import logged, deco_arg\n\n\n@logged\ndef task():\n    return 1\n\n\n" +
        "@deco_arg(3)\ndef task2():\n    return 2\n",
    };
    mkdirSync(join(stdlib, "pk"), { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(stdlib, name), text);
    const g = open();
    await g.code.index(stdlib);
    expect((await resolved(g)).sort()).toEqual([
      "CALLS file:tasks.py function:decorators.py:deco_arg import",
      "CALLS file:tasks.py function:decorators.py:logged import",
      "CALLS function:pk/a.py:only_stdlib function:pk/helpers.py:dumps import",
      "IMPORTS file:pk/a.py file:pk/helpers.py path",
      "IMPORTS file:tasks.py file:decorators.py path",
    ]);
  });

  it("preserves a variable's known binding across a self-copy", async () => {
    writeFileSync(join(selfcopy, "m.ts"), SELF_COPY);
    const g = open();
    await g.code.index(selfcopy);
    expect((await resolved(g)).sort()).toEqual([
      "CALLS function:m.ts:use function:m.ts:helper scope",
      "REFERENCES function:m.ts:use function:m.ts:helper scope",
    ]);
  });
});
