import { expect, it } from "vitest";
import { available, parseFile } from "../src/code/parse.js";

const JAVASCRIPT = available("javascript");
const RUST = available("rust");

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

it("reports which grammars are installed", () => {
  expect(available("python")).toBe(true);
  expect(available("swift")).toBe(false);
});
