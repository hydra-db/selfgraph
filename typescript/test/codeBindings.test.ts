import { expect, it } from "vitest";
import { parseFile } from "../src/code/parse.js";
import { cleanType } from "../src/code/resolve.js";

/**
 * Parse an inline source and list its bindings.
 *
 * @param language (string): the language id.
 * @param path (string): the file path, relative to its root.
 * @param text (string): the source.
 * @return (Promise<string>): each binding's kind, name, value, line, and owner when set, "-" for an empty field, comma-joined.
 */
async function bindings(language: string, path: string, text: string): Promise<string> {
  const model = await parseFile({ root: 0, path, source_id: path, language, text });
  return model.bindings
    .map((b) => [b.kind, b.name || "-", b.value || "-", b.span.line, ...(b.owner === null ? [] : [b.owner])].join(" "))
    .join(", ");
}

it("binds Go aliases, receivers, and results, and Ruby instance fields", async () => {
  const go =
    'package main\nimport (\n  f "fmt"\n  . "strings"\n)\ntype S struct { db *DB }\n' +
    "func (s *S) Run() (*Result, error) {\n  y := s.db.Query()\n  for _, v := range items {}\n  return y, nil\n}\n";
  expect(await bindings("go", "main.go", go)).toBe(
    "import f fmt 3, import - strings 4, star - strings 4, field db type:DB 6, var s type:S 7, " +
      "return - type:Result 7 1, var y call:s.db.Query 8, loop v copy:items 9, result - copy:y 10",
  );
  const ruby = "class A < B::C\n  def f(n)\n    @x = C.new\n    y = n\n  end\nend\n";
  expect(await bindings("ruby", "a.rb", ruby)).toBe(
    "base B::C - 1, var n - 2, field @x call:C.new 3, var y - 4, var y copy:n 4",
  );
});

it("reduces written types to the class or element they name", () => {
  const written = ["-> Optional[List[Item]]", ": str | None", "Box<Rc<Node>>", "&mut Vec<pkg::Item>", "T[]", "'Fwd'"];
  const expected = ["elems:Item", "type:str", "type:Node", "elems:pkg::Item", "elems:T", "type:Fwd"];
  expect(written.map(cleanType)).toEqual(expected);
  expect(["Promise<Map<K, V>>", "A | B", "auto", "(int, str)"].map(cleanType)).toEqual(["type:Map", "", "", ""]);
});
