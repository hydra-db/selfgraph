import { expect, it } from "vitest";
import { assignIds, fileFacts, MAX_ID_BYTES } from "../src/code/facts.js";
import type { ProjectModel } from "../src/code/model.js";
import { parseFile } from "../src/code/parse.js";
import { contentHash } from "../src/ids.js";
import { cpLen, utf8 } from "../src/internal/py.js";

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
  const out: ProjectModel = { roots: ["/r"], names: ["r"], files: models };
  assignIds(out);
  return out;
}

it("shortens ids over the size limit and ends them in a digest of the whole", async () => {
  const path = `${"\u00e9".repeat(600)}.py`;
  const model = (await project(["python", path, "def f(): pass\n"])).files[0]!;
  const raw = utf8(`file:${path}`);
  expect(raw.length).toBeGreaterThan(MAX_ID_BYTES);
  expect(model.id).toBe(`file:${"\u00e9".repeat(484)}~${contentHash(raw)}`);
  expect(utf8(model.id).length).toBeLessThanOrEqual(MAX_ID_BYTES);
  expect(model.declarations[0]!.id.endsWith(`~${contentHash(utf8(`function:${path}:f`))}`)).toBe(true);
});

it("quotes evidence that slices back out of the file text", async () => {
  const text = "s = '\u{1f600}'\nclass \u00c9t\u00e9:\n    def m(self):\n        f('\u{1f600}')\nimport os\n";
  const facts = fileFacts((await project(["python", "m.py", text])).files[0]!, []);
  const evidence = facts.relations.flatMap((r) => r.evidence);
  expect(evidence).toHaveLength(4);
  const points = [...text];
  for (const item of evidence) {
    expect(points.slice(item.start_offset, item.end_offset).join("")).toBe(item.quote);
    expect(item.end_offset - item.start_offset).toBe(cpLen(item.quote));
  }
});
