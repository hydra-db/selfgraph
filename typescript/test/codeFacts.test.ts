import { expect, it } from "vitest";
import { assignIds } from "../src/code/facts.js";
import type { ProjectModel } from "../src/code/model.js";
import { parseFile } from "../src/code/parse.js";

/**
 * Parse inline sources into a project with ids assigned.
 *
 * @param files ([string, string, string][]): the language, path, and text of each file.
 * @return (Promise<ProjectModel>): the project.
 */
async function project(...files: [string, string, string][]): Promise<ProjectModel> {
  const models = [];
  for (const [language, path, text] of files)
    models.push(await parseFile({ root: 0, path, source_id: path, language, text }));
  const out: ProjectModel = { roots: ["/r"], files: models };
  assignIds(out);
  return out;
}

it("passes the number of a file told apart by case to its declarations and call sites", async () => {
  const out = await project(
    ["python", "Util.py", "def run(): pass\n"],
    ["python", "util.py", "def run(): pass\nrun()\n"],
  );
  expect(out.files.map((f) => f.id)).toEqual(["file:util.py", "file:util.py#2"]);
  expect(out.files.flatMap((f) => f.declarations.map((d) => d.id))).toEqual([
    "function:util.py:run",
    "function:util.py#2:run",
  ]);
  expect(out.files[1]!.calls.map((c) => c.id)).toEqual(["callsite:util.py#2:run"]);
  const long = "d/".repeat(600);
  const deep = await project(
    ["python", `${long}Util.py`, "def run(): pass\n"],
    ["python", `${long}util.py`, "def run(): pass\n"],
  );
  expect(new Set(deep.files.flatMap((f) => f.declarations.map((d) => d.id))).size).toBe(2);
});
