import { expect, it } from "vitest";
import type { FileModel } from "../src/code/model.js";
import { available, parseFile } from "../src/code/parse.js";

/**
 * Parse an inline Python source.
 *
 * @param text (string): the source.
 * @return (Promise<FileModel>): the parsed file.
 */
function parse(text: string): Promise<FileModel> {
  return parseFile({ root: 0, path: "m.py", source_id: "m.py", language: "python", text });
}

it("cuts the signature and excerpt to their bounds in code points", async () => {
  const out = await parse(
    `def f(a='${"\u{1f600}".repeat(600)}'):\n    return '${"\u00e9".repeat(2500)}'\ndef g():  \t\n    pass\n`,
  );
  const [first, second] = out.declarations;
  expect([Array.from(first!.signature).length, first!.signature.startsWith("def f(a='\u{1f600}")]).toEqual([500, true]);
  expect([Array.from(first!.excerpt).length, first!.excerpt.endsWith("\u00e9")]).toEqual([2400, true]);
  expect([second!.signature, second!.excerpt]).toEqual(["def g():", "def g():  \t\n    pass"]);
});

it("reports which grammars are installed", () => {
  expect(available("python")).toBe(true);
  expect(available("swift")).toBe(false);
});
