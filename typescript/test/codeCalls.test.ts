import { expect, it } from "vitest";
import type { FileModel } from "../src/code/model.js";
import { parseFile } from "../src/code/parse.js";

/**
 * Parse an inline source.
 *
 * @param language (string): the language id.
 * @param path (string): the file path, relative to its root.
 * @param text (string): the source.
 * @return (Promise<FileModel>): the parsed file.
 */
function parse(language: string, path: string, text: string): Promise<FileModel> {
  return parseFile({ root: 0, path, source_id: path, language, text });
}

/**
 * List a parsed file's module references as tuples.
 *
 * @param model (FileModel): the parsed file.
 * @return ([string, string, boolean, number][]): the specifier, module name, relative flag, and line of each reference.
 */
function modules(model: FileModel): [string, string, boolean, number][] {
  return model.modules.map((m) => [m.specifier, m.module, m.relative, m.span.line]);
}

it("records JavaScript require and dynamic import as module references, not calls", async () => {
  const text = 'const x = require("./x");\nconst y = require(name);\nimport("../z").then((r) => r.go());\nnew C();\n';
  const out = await parse("javascript", "lib/m.js", text);
  expect(modules(out)).toEqual([
    ["./x", "lib/x", true, 1],
    ["../z", "z", true, 3],
  ]);
  expect(out.modules[0]!.excerpt).toBe('require("./x")');
  expect(out.calls.map((c) => c.callee)).toEqual(["require", 'import("../z").then', "r.go", "C"]);
});
