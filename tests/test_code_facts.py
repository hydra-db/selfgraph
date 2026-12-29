import pytest

from selfgraph.code._facts import MAX_ID_BYTES, assign_ids, file_facts
from selfgraph.code._languages import LANGUAGES
from selfgraph.code._model import ProjectModel, SourceFile
from selfgraph.code._parse import parse_file
from selfgraph.ids import content_hash


def project(*files):
    """Parse inline sources into a project with ids assigned, skipping the test when a grammar is not installed.

    @param files (tuple[str, str, str]): the language, path, and text of each file.
    @return (ProjectModel): the project.
    """
    models = []
    for language, path, text in files:
        pytest.importorskip(LANGUAGES[language]["grammar"]["module"])
        models.append(parse_file(SourceFile(0, path, path, language, text)))
    out = ProjectModel(["/r"], models)
    assign_ids(out)
    return out


def relations(facts):
    """List a file's relations as tuples.

    @param facts (dict): the file's facts.
    @return (list[tuple[str, str, str, dict]]): the from id, type, to id, and properties of each relation.
    """
    return [(r["from_entity"], r["type"], r["to_entity"], r["properties"]) for r in facts["relations"]]


def test_ids_are_lowercase_and_names_that_collide_by_case_get_a_numbered_suffix():
    out = project(("python", "a.py", "x = 1\n"), ("python", "A.py", "class Run:\n    pass\ndef run(): pass\n"))
    assert [f.id for f in out.files] == ["file:a.py#2", "file:a.py"]
    assert [d.id for d in out.files[1].declarations] == ["class:a.py:run", "function:a.py:run"]
    twin = project(("python", "m.py", "def Go(): pass\ndef go(): pass\ndef GO(): pass\n")).files[0]
    assert [d.id for d in twin.declarations] == ["function:m.py:go", "function:m.py:go#2", "function:m.py:go#3"]


def test_a_file_numbered_apart_by_case_passes_its_number_to_its_declarations_and_call_sites():
    out = project(("python", "Util.py", "def run(): pass\n"), ("python", "util.py", "def run(): pass\nrun()\n"))
    assert [f.id for f in out.files] == ["file:util.py", "file:util.py#2"]
    assert [d.id for f in out.files for d in f.declarations] == ["function:util.py:run", "function:util.py#2:run"]
    assert [c.id for c in out.files[1].calls] == ["callsite:util.py#2:run"]
    long = "d/" * 600
    out = project(("python", f"{long}Util.py", "def run(): pass\n"), ("python", f"{long}util.py", "def run(): pass\n"))
    assert len({d.id for f in out.files for d in f.declarations}) == 2


def test_ids_over_the_size_limit_are_shortened_and_end_in_a_digest_of_the_whole():
    path = "\u00e9" * 600 + ".py"
    model = project(("python", path, "def f(): pass\n")).files[0]
    raw = f"file:{path}".encode()
    assert len(raw) > MAX_ID_BYTES
    assert model.id == "file:" + "\u00e9" * 484 + "~" + content_hash(raw)
    assert len(model.id.encode()) <= MAX_ID_BYTES
    assert model.declarations[0].id.endswith("~" + content_hash(f"function:{path}:f".encode()))


def test_module_ids_are_scoped_by_language_and_typescript_shares_javascript_modules():
    out = project(
        ("python", "a.py", "import lib\n"),
        ("typescript", "b.ts", 'import x from "lib";\n'),
        ("javascript", "c.js", 'const y = require("lib");\n'),
    )
    assert [[m.id for m in f.modules] for f in out.files] == [
        ["module:python:lib"],
        ["module:javascript:lib"],
        ["module:javascript:lib"],
    ]
    module = file_facts(out.files[1], [])["entities"][1]
    assert module == {
        "id": "module:javascript:lib",
        "type": "Module",
        "name": "lib",
        "properties": {"language": "javascript", "relative": False},
    }


def test_call_sites_are_deduplicated_and_relations_keep_line_or_lines():
    text = "import os\nimport os\nclass K:\n    def m(self):\n        go()\n        go(); go()\ngo()\n"
    model = project(("python", "m.py", text)).files[0]
    facts = file_facts(model, [])
    assert [e["id"] for e in facts["entities"] if e["type"] == "CallSite"] == ["callsite:m.py:go"]
    assert relations(facts) == [
        ("file:m.py", "CONTAINS", "class:m.py:k", {"line": 3}),
        ("class:m.py:k", "CONTAINS", "method:m.py:k.m", {"line": 4}),
        ("file:m.py", "USES_MODULE", "module:python:os", {"lines": [1, 2]}),
        ("method:m.py:k.m", "CALL_SITE", "callsite:m.py:go", {"lines": [5, 6], "unresolved": 3}),
        ("file:m.py", "CALL_SITE", "callsite:m.py:go", {"lines": [7], "unresolved": 1}),
    ]
    assert len(facts["relations"][3]["evidence"]) == 3
    assert facts["entities"][2]["aliases"] == ["m"]
