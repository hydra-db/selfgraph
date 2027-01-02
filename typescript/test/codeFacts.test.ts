import { expect, it } from "vitest";
import { assignIds, MAX_ID_BYTES } from "../src/code/facts.js";
import type { ProjectModel } from "../src/code/model.js";
import { parseFile } from "../src/code/parse.js";
import { contentHash } from "../src/ids.js";
import { utf8 } from "../src/internal/py.js";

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

it("lowercases ids and numbers names that collide by case", async () => {
  const out = await project(
    ["python", "a.py", "x = 1\n"],
    ["python", "A.py", "class Run:\n    pass\ndef run(): pass\n"],
  );
  expect(out.files.map((f) => f.id)).toEqual(["file:a.py#2", "file:a.py"]);
  expect(out.files[1]!.declarations.map((d) => d.id)).toEqual(["class:a.py:run", "function:a.py:run"]);
  const twin = (await project(["python", "m.py", "def Go(): pass\ndef go(): pass\ndef GO(): pass\n"])).files[0]!;
  expect(twin.declarations.map((d) => d.id)).toEqual(["function:m.py:go", "function:m.py:go#2", "function:m.py:go#3"]);
});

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

it("shortens ids over the size limit and ends them in a digest of the whole", async () => {
  const path = `${"\u00e9".repeat(600)}.py`;
  const model = (await project(["python", path, "def f(): pass\n"])).files[0]!;
  const raw = utf8(`file:${path}`);
  expect(raw.length).toBeGreaterThan(MAX_ID_BYTES);
  expect(model.id).toBe(`file:${"\u00e9".repeat(484)}~${contentHash(raw)}`);
  expect(utf8(model.id).length).toBeLessThanOrEqual(MAX_ID_BYTES);
  expect(model.declarations[0]!.id.endsWith(`~${contentHash(utf8(`function:${path}:f`))}`)).toBe(true);
});
