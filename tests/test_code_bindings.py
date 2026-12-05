from importlib import resources

import pytest

from selfgraph.code._languages import LANGUAGES, tables
from selfgraph.code._model import SourceFile
from selfgraph.code._parse import available, parse_file
from selfgraph.code._resolve import clean_type


def bindings(language, path, text):
    """Parse an inline source and list its bindings, skipping the test when the language's grammar is not installed.

    @param language (str): the language id.
    @param path (str): the file path, relative to its root.
    @param text (str): the source.
    @return (str): each binding's kind, name, value, line, and owner when set, "-" for an empty field, comma-joined.
    """
    pytest.importorskip(LANGUAGES[language]["grammar"]["module"])
    model = parse_file(SourceFile(0, path, path, language, text))
    rows = [
        [b.kind, b.name or "-", b.value or "-", b.span.line] + ([] if b.owner is None else [b.owner])
        for b in model.bindings
    ]
    return ", ".join(" ".join(map(str, row)) for row in rows)


def test_python_bindings_hold_imports_bases_fields_types_and_returns():
    text = "from .a import b as c\nfrom x import *\nclass K(Base):\n    n: int = 0\n"
    text += "    def m(self, s: Service) -> list[Item]:\n        self.x = make()\n        for i in items:\n"
    text += "            pass\n        with open(p) as fh:\n            return s.go()\n"
    assert bindings("python", "m.py", text) == (
        "import c .a#b 1, star - x 2, base Base - 3, field n type:int 4, var n type:int 4, "
        "sig - (self, s: Service) 5 1, var self - 5, "
        "var s type:Service 5, return - elems:Item 5 1, field x call:make 6, loop i copy:items 7, "
        "enter fh call:open 9, result - call:s.go 10"
    )


def test_typescript_bindings_hold_imports_reexports_heritage_and_declared_returns():
    text = 'import d, { b as e } from "./b";\nexport * from "./all";\nclass K extends Base implements I {\n'
    text += "  m(o?: Opt): Promise<R> { this.z = o.n; return run(o); }\n}\nexport default K;\n"
    assert bindings("typescript", "m.ts", text) == (
        "import d ./b#default 1, import e ./b#b 1, reexport - - 2, star - ./all 2, base Base - 3, base I - 3, "
        "sig - (o?: Opt) 4 1, "
        "var o - 4, var o - 4, var o type:Opt 4, return - type:R 4 1, field z path:o.n 4, result - call:run 4, "
        "default K - 6"
    )


def test_go_and_ruby_bindings_hold_aliases_receivers_results_and_instance_fields():
    text = 'package main\nimport (\n  f "fmt"\n  . "strings"\n)\ntype S struct { db *DB }\n'
    text += (
        "func (s *S) Run() (*Result, error) {\n  y := s.db.Query()\n  for _, v := range items {}\n  return y, nil\n}\n"
    )
    assert bindings("go", "main.go", text) == (
        "import f fmt 3, import - strings 4, star - strings 4, field db type:DB 6, var s type:S 7, "
        "return - type:Result 7 1, var y call:s.db.Query 8, loop v copy:items 9, result - copy:y 10"
    )
    text = "class A < B::C\n  def f(n)\n    @x = C.new\n    y = n\n  end\nend\n"
    assert (
        bindings("ruby", "a.rb", text) == "base B::C - 1, var n - 2, field @x call:C.new 3, var y - 4, var y copy:n 4"
    )


def test_clean_type_reduces_written_types_to_the_class_or_element_they_name():
    written = ["-> Optional[List[Item]]", ": str | None", "Box<Rc<Node>>", "&mut Vec<pkg::Item>", "T[]", "'Fwd'"]
    expected = ["elems:Item", "type:str", "type:Node", "elems:pkg::Item", "elems:T", "type:Fwd"]
    assert [clean_type(t) for t in written] == expected
    assert [clean_type(t) for t in ("Promise<Map<K, V>>", "A | B", "auto", "(int, str)")] == ["type:Map", "", "", ""]


def test_every_language_with_resolution_queries_loads_and_compiles_them():
    for language in LANGUAGES:
        names = tables(language).get("resolve", {}).get("queries", [])
        if not names or not available(language):
            continue
        for name in names:
            owner, _, file = name.rpartition("/")
            found = (
                resources.files(LANGUAGES[owner]["grammar"]["module"]).joinpath("queries", file)
                if owner
                else resources.files("selfgraph.code").joinpath("queries", file + ".scm")
            )
            assert found.is_file(), (language, name)
        assert parse_file(SourceFile(0, "m", "m", language, "")).bindings == [], language
