import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { assignIds } from "../src/code/facts.js";
import type { ResolvedEdge } from "../src/code/model.js";
import { parseFile } from "../src/code/parse.js";
import { resolve } from "../src/code/resolve.js";
import { PY } from "./conformance/helpers.js";

const cases: { name: string; files: Record<string, string>; required: string[][]; forbidden: string[][] }[] =
  JSON.parse(readFileSync(new URL("../../tests/_quality_cases.json", import.meta.url), "utf8"));
let paired: Record<string, ResolvedEdge[]> = {};
if (PY) {
  const python = spawnSync(PY, ["../tests/test_code_quality.py", "--emit"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
  });
  if (python.status !== 0) throw new Error(python.stderr);
  paired = JSON.parse(python.stdout);
}

for (const fixture of cases) {
  it.skipIf(!PY)(fixture.name, async () => {
    const files = await Promise.all(
      Object.entries(fixture.files).map(([path, text]) =>
        parseFile({ root: 0, path, source_id: path, language: path.endsWith(".ts") ? "typescript" : "python", text }),
      ),
    );
    const project = { roots: ["/quality"], names: [""], files };
    assignIds(project);
    const edges = resolve(project);
    expect(edges).toEqual(paired[fixture.name]);
    const actual = edges.map((edge) => [edge.type, edge.from_id, edge.to_id]);
    for (const edge of fixture.required) expect(actual).toContainEqual(edge);
    for (const edge of fixture.forbidden) expect(actual).not.toContainEqual(edge);
  });
}
