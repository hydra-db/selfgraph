import { expect, it } from "vitest";
import type { FileModel } from "../src/code/model.js";
import { available, parseFile } from "../src/code/parse.js";

const JAVASCRIPT = available("javascript");
const RUST = available("rust");

/**
 * Parse an inline Python source.
 *
 * @param text (string): the source.
 * @return (Promise<FileModel>): the parsed file.
 */
function parse(text: string): Promise<FileModel> {
  return parseFile({ root: 0, path: "m.py", source_id: "m.py", language: "python", text });
}

it.skipIf(!JAVASCRIPT)("names object literal methods by what holds the object", async () => {
  const text =
    "const a = { act() {} }\nconst b = { act() {}, x: { y() {} } }\nmodule.exports = { q() {} }\nf({ z() {} })\n";
  const out = await parseFile({ root: 0, path: "m.js", source_id: "m.js", language: "javascript", text });
  expect(out.declarations.map((d) => d.qualified)).toEqual(["a.act", "b.act", "b.x.y", "module.exports.q", "z"]);
  const split =
    "module.\n  // the api\n  exports /* é */ = { q() {}, [\n'k'\n]: { r() {} } }\na\n  ?.b['x\\\n y'].c = { s() {} }\n";
  const lines = await parseFile({ root: 0, path: "m.js", source_id: "m.js", language: "javascript", text: split });
  const names = ["module.exports.q", "module.exports.[ 'k' ].r", "a?.b['x\\ y'].c.s"];
  expect(lines.declarations.map((d) => d.qualified)).toEqual(names);
  expect(lines.notices.filter((n) => n.code === "invalid_name")).toEqual([]);
});

it.skipIf(!RUST)("names one module per path of a Rust use list", async () => {
  const text = "use std::{fs, io::{self, Read as R}};\nuse crate::{a::b /* c */};\n";
  const out = await parseFile({ root: 0, path: "m.rs", source_id: "m.rs", language: "rust", text });
  expect(out.modules.map((m) => m.module)).toEqual(["std::fs", "std::io", "std::io::Read", "crate::a::b"]);
});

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
