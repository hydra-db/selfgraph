import pytest

from selfgraph.code._languages import LANGUAGES
from selfgraph.code._model import SourceFile
from selfgraph.code._parse import parse_file


def parse(language, path, text):
    """Parse an inline source, skipping the test when the language's grammar is not installed.

    @param language (str): the language id.
    @param path (str): the file path, relative to its root.
    @param text (str): the source.
    @return (FileModel): the parsed file.
    """
    pytest.importorskip(LANGUAGES[language]["grammar"]["module"])
    return parse_file(SourceFile(0, path, path, language, text))


def modules(model):
    """List a parsed file's module references as tuples.

    @param model (FileModel): the parsed file.
    @return (list[tuple[str, str, bool, int]]): the specifier, module name, relative flag, and line of each reference.
    """
    return [(m.specifier, m.module, m.relative, m.span.line) for m in model.modules]


def test_calls_record_the_callee_as_written_and_the_declaration_that_makes_them():
    out = parse(
        "python",
        "m.py",
        "class K:\n    def m(self):\n        self.n(os.path.join('a'))\n        def inner():\n            g()\nh(  x )\n",
    )
    assert [(c.callee, c.caller, c.span.line) for c in out.calls] == [
        ("self.n", 1, 3),
        ("os.path.join", 1, 3),
        ("g", 2, 5),
        ("h", None, 6),
    ]
    assert out.calls[1].excerpt == "os.path.join('a')"
    ts = parse(
        "typescript", "m.ts", "class A { m() { new Map<string, number>(); this.q?.(1); } }\nconst f = () => g();\n"
    )
    assert [(c.callee, c.caller) for c in ts.calls] == [("Map", 1), ("this.q", 1), ("g", 2)]
    assert (ts.modules, ts.notices) == ([], [])


def test_python_imports_become_module_names_and_relative_ones_resolve_against_the_file():
    text = "import os, a.b as c\nfrom ..pkg.mod import x\nfrom . import y\nfrom .z import w\nfrom ... import top\n"
    assert modules(parse("python", "src/app/m.py", text)) == [
        ("os", "os", False, 1),
        ("a.b", "a.b", False, 1),
        ("..pkg.mod", "src/pkg/mod", True, 2),
        (".", "src/app", True, 3),
        (".z", "src/app/z", True, 4),
        ("...", ".", True, 5),
    ]
    assert parse("python", "m.py", "import os\nos.getcwd()\n").calls[0].callee == "os.getcwd"


def test_typescript_imports_and_reexports_become_module_names():
    text = (
        'import a, { b } from "./b";\nimport type { T } from "../../t";\nexport * from "@lib/x";\n'
        "export { y as z } from './y';\nexport const k = 1;\n"
    )
    out = parse("typescript", "src/a/m.ts", text)
    assert modules(out) == [
        ("./b", "src/a/b", True, 1),
        ("../../t", "t", True, 2),
        ("@lib/x", "@lib/x", False, 3),
        ("./y", "src/a/y", True, 4),
    ]
    assert out.modules[3].excerpt == "export { y as z } from './y';"


def test_javascript_require_and_dynamic_import_are_module_references_not_calls():
    text = 'const x = require("./x");\nconst y = require(name);\nimport("../z").then((r) => r.go());\nnew C();\n'
    out = parse("javascript", "lib/m.js", text)
    assert modules(out) == [("./x", "lib/x", True, 1), ("../z", "z", True, 3)]
    assert out.modules[0].excerpt == 'require("./x")'
    assert [c.callee for c in out.calls] == ["require", 'import("../z").then', "r.go", "C"]


def test_syntax_errors_give_at_most_twenty_notices_one_per_line_in_line_order():
    out = parse("python", "m.py", "f(1 2)\n" * 25)
    assert [n.line for n in out.notices] == list(range(1, 21))
    assert {(n.path, n.code) for n in out.notices} == {("m.py", "syntax_error")}
    assert out.notices[0].message == "line 1 has a syntax error"
    missing = parse("python", "m.py", "x = 1\ndef f(:\n    pass\n").notices
    assert [n.model_dump() for n in missing] == [
        {"path": "m.py", "line": 2, "code": "syntax_error", "message": "line 2 has a missing )"}
    ]
