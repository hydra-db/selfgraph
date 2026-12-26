import os
import subprocess
import sys
from pathlib import Path

import pytest
from helpers import fresh_graph, run

from selfgraph import CodeLimits, ValidationError
from selfgraph.code._languages import LANGUAGES

FIXTURE = Path(__file__).parent / "fixtures" / "code"
EXPECTED = {
    "class:app/main.py:service.config",
    "method:app/main.py:service.run",
    "function:app/models.py:format_name",
    "interface:web/index.ts:greeter",
    "method:web/index.ts:console.greet",
    "function:web/index.ts:shout",
    "function:web/view.tsx:render",
    "class:web/util.js:loader",
    "method:web/util.js:loader.read",
    "function:web/util.js:load",
}
BY_LANGUAGE = {
    "java": [
        "class:java/sample.java:sample",
        "method:java/sample.java:sample.run",
        "interface:java/sample.java:sample.inner",
    ],
    "go": ["struct:go/sample.go:store", "interface:go/sample.go:reader", "method:go/sample.go:store.read"],
    "rust": ["namespace:rust/lib.rs:store", "method:rust/lib.rs:store.store.new", "interface:rust/lib.rs:named"],
    "c": ["function:c/sample.c:add", "struct:c/sample.h:point"],
    "cpp": ["class:cpp/sample.cpp:shapes.circle", "method:cpp/sample.cpp:shapes.circle.scale"],
    "c_sharp": ["namespace:csharp/sample.cs:fixture", "method:csharp/sample.cs:fixture.sample.greet"],
    "kotlin": ["interface:kotlin/sample.kt:greeter", "method:kotlin/sample.kt:string.shout"],
    "ruby": ["namespace:ruby/sample.rb:fixture", "method:ruby/sample.rb:fixture.sample.build"],
    "php": ["namespace:php/sample.php:fixture", "method:php/sample.php:sample.format"],
    "bash": ["function:shell/run.sh:greet", "function:shell/run.sh:main"],
    "lua": ["function:lua/sample.lua:m.greet", "function:lua/sample.lua:helper"],
    "scala": ["class:scala/sample.scala:sample", "interface:scala/sample.scala:sample.named"],
    "elixir": ["namespace:elixir/sample.ex:fixture.sample", "function:elixir/sample.ex:fixture.sample.private_greet"],
    "solidity": ["class:solidity/sample.sol:sample", "method:solidity/sample.sol:sample.total"],
    "julia": ["namespace:julia/sample.jl:fixture", "struct:julia/sample.jl:fixture.counter"],
}
for language in ("python", "typescript", "javascript", *BY_LANGUAGE):
    pytest.importorskip(LANGUAGES[language]["grammar"]["module"])


def entity_ids(g) -> set[str]:
    """List the ids of every entity in a graph.

    @param g (SelfGraph): the graph.
    @return (set[str]): the entity ids.
    """

    async def collect():
        return {e.id async for e in g.entities.iterate()}

    return run(collect())


def relations(g, **filters) -> list:
    """List a graph's current relations.

    @param g (SelfGraph): the graph.
    @param filters (Any): the relations.iterate filters.
    @return (list[Relation]): the relations.
    """

    async def collect():
        return [r async for r in g.relations.iterate(**filters)]

    return run(collect())


def test_julia_definitions_macros_and_includes_are_read_and_resolved():
    g = fresh_graph("code-julia")
    run(g.code.index(str(FIXTURE)))
    assert {
        "type:julia/sample.jl:fixture.shape",
        "function:julia/sample.jl:fixture.scale",
        "function:julia/sample.jl:fixture.base.length",
        "function:julia/sample.jl:fixture.@twice",
    } <= entity_ids(g)
    calls = {r.to_entity for r in relations(g, type="CALL_SITE")}
    assert {"callsite:julia/sample.jl:base.@show", "callsite:julia/sample.jl:f"} <= calls
    assert not {"callsite:julia/sample.jl:scale", "callsite:julia/sample.jl:base.length"} & calls
    modules = {r.to_entity for r in relations(g, type="USES_MODULE")}
    assert {"module:julia:base.iterators", "module:julia:statistics", "module:julia:julia/helpers.jl"} <= modules
    (imported,) = relations(g, from_entity="file:julia/sample.jl", type="IMPORTS")
    assert imported.to_entity == "file:julia/helpers.jl"
    main = relations(g, from_entity="function:julia/sample.jl:fixture.main")
    assert {(r.type, r.to_entity) for r in main if r.type in ("CALLS", "CONSTRUCTS")} == {
        ("CONSTRUCTS", "struct:julia/sample.jl:fixture.circle"),
        ("CALLS", "function:julia/sample.jl:fixture.area"),
        ("CALLS", "function:julia/sample.jl:fixture.@twice"),
        ("CALLS", "function:julia/helpers.jl:shout"),
    }


def test_elixir_defs_php_members_and_ruby_scala_shell_imports_are_read():
    g = fresh_graph("code-languages-more")
    run(g.code.index(str(FIXTURE)))
    calls = {r.to_entity for r in relations(g, type="CALL_SITE")}
    assert {"callsite:php/sample.php:$this.format", "callsite:php/sample.php:bar.name"} <= calls
    assert not {"callsite:elixir/sample.ex:defmodule", "callsite:elixir/sample.ex:alias"} & calls
    (greet,) = relations(g, to_entity="callsite:elixir/sample.ex:greet", type="CALL_SITE")
    assert greet.properties["lines"] == [7]
    modules = {r.to_entity for r in relations(g, type="USES_MODULE")}
    assert {
        "module:ruby:ruby/helpers",
        "module:scala:scala.collection.mutable",
        "module:bash:shell/env.sh",
        "module:elixir:fixture.helpers",
    } <= modules


def test_java_go_rust_c_cpp_csharp_and_kotlin_yield_their_declarations():
    g = fresh_graph("code-languages")
    result = run(g.code.index(str(FIXTURE)))
    ids = entity_ids(g)
    assert {language: sorted(set(expected) - ids) for language, expected in BY_LANGUAGE.items()} == {
        language: [] for language in BY_LANGUAGE
    }
    assert {f.language for f in result.files} == {"python", "typescript", "tsx", "javascript", *BY_LANGUAGE}
    go = run(g.entities.get("method:go/sample.go:store.read"))
    assert go.name == "Store.Read" and go.properties["signature"] == "func (s *Store) Read() string {"
    calls = {r.to_entity for r in relations(g, type="CALL_SITE")}
    assert {"callsite:java/sample.java:names.size", "callsite:go/sample.go:store"} <= calls
    modules = {r.to_entity for r in relations(g, type="USES_MODULE")}
    assert {"module:go:strings", "module:c_sharp:system.collections.generic", "module:c:c/sample.h"} <= modules


def test_the_core_imports_without_the_code_extra():
    code = "import sys, selfgraph; selfgraph.CodeIndexResult; sys.exit('tree_sitter' in sys.modules)"
    assert subprocess.run([sys.executable, "-c", code]).returncode == 0


def test_python_typescript_tsx_and_javascript_yield_their_declarations():
    g = fresh_graph("code")
    result = run(g.code.index(str(FIXTURE)))
    assert entity_ids(g) >= EXPECTED
    assert {f.status for f in result.files} == {"added"}
    main = run(g.entities.get("method:app/main.py:service.run"))
    assert main.type == "Method" and main.name == "Service.run" and main.aliases == ["run"]
    assert main.properties["line"] == 9 and main.properties["signature"] == "def run(self, user: User) -> str:"
    again = run(g.code.index(FIXTURE))
    assert {f.status for f in again.files} == {"unchanged"}
    assert all(f.source_diff is None for f in again.files)


def test_ids_are_the_same_in_two_namespaces():
    first, second = fresh_graph("code-a"), fresh_graph("code-b")
    run(first.code.index(str(FIXTURE)))
    run(second.code.index(str(FIXTURE)))
    assert entity_ids(first) == entity_ids(second)
    assert {r.id for r in relations(first)} == {r.id for r in relations(second)}


def test_evidence_quotes_the_lines_it_cites():
    g = fresh_graph("code-evidence")
    run(g.code.index(str(FIXTURE)))
    for path, target in (
        ("app/main.py", "function:app/main.py:service.run.helper"),
        ("app/unicode.py", "function:app/unicode.py:after"),
        ("web/index.ts", "function:web/index.ts:start"),
    ):
        text = (FIXTURE / path).read_text("utf-8")
        entity = run(g.entities.get(target))
        (rel,) = relations(g, to_entity=target, type="CONTAINS")
        (ev,) = [e for e in run(g.relations.evidence(rel.id)).items if e.quote]
        assert ev.source_id == path
        assert text[ev.start_offset : ev.end_offset] == ev.quote
        assert text.count("\n", 0, ev.start_offset) + 1 == entity.properties["line"] == rel.properties["line"]
    (call,) = relations(g, to_entity="callsite:app/unicode.py:café", type="CALL_SITE")
    assert call.from_entity == "function:app/unicode.py:after" and call.properties["lines"] == [7]


CHAINS = {
    "web.js": 'fetch("/users", /* all */ { cache: "no-store" }).then((r) => r.json())\n'
    "fetch(url) // why\n  .then(done).catch(log)\nplain.go(1)\n",
    "A.java": "class A { void f() { a.b(1)/* c */.c(2).d(); new B(3).e(); } }",
    "a.rb": "user.name.upcase\nitems.map { |x| x + 1 }.join(',')\n",
}
CHAIN_IDS = [
    "callsite:a.java:a.b",
    "callsite:a.java:a.b().c",
    "callsite:a.java:a.b().c().d",
    "callsite:a.java:b",
    "callsite:a.java:new-b().e",
    "callsite:a.rb:items.map",
    "callsite:a.rb:items.map().join",
    "callsite:a.rb:user.name",
    "callsite:a.rb:user.name.upcase",
    "callsite:web.js:fetch",
    "callsite:web.js:fetch().then",
    "callsite:web.js:fetch().then#2",
    "callsite:web.js:fetch().then().catch",
    "callsite:web.js:plain.go",
    "callsite:web.js:r.json",
]


def test_a_chained_call_is_named_without_the_arguments_and_comments_of_the_inner_calls(tmp_path):
    for name, text in CHAINS.items():
        (tmp_path / name).write_text(text, encoding="utf-8")
    g = fresh_graph("code-chains")
    run(g.code.index(str(tmp_path)))
    sites = {e.id: e.name for e in run(g.entities.list(type="CallSite", limit=50)).items}
    assert sorted(sites) == CHAIN_IDS
    assert sites["callsite:web.js:fetch().then#2"] == "fetch().then"
    (tmp_path / "web.js").write_text(CHAINS["web.js"].replace("no-store", "reload").replace("all", "some"), "utf-8")
    run(g.code.index(str(tmp_path)))
    assert sorted(e.id for e in run(g.entities.list(type="CallSite", limit=50)).items) == CHAIN_IDS


def test_bad_files_are_skipped_or_noticed_with_reasons():
    g = fresh_graph("code-notices")
    result = run(g.code.index(str(FIXTURE)))
    assert {s.path: s.reason for s in result.skipped} == {
        "README.md": "unsupported",
        "data/blob.c": "binary",
        "data/latin1.py": "not_utf8",
        "swift/Sample.swift": "no_grammar",
        "web/app.min.js": "generated",
    }
    assert [(n.path, n.line, n.code) for n in result.notices] == [("broken/bad.py", 5, "syntax_error")]
    assert {"function:broken/bad.py:ok", "function:broken/bad.py:broken", "function:c/sample.c:add"} <= entity_ids(g)
    assert "app/keep.tmp.py" in {f.path for f in result.files} and result.ignored == 4


def test_bounds_are_enforced_before_any_write():
    g = fresh_graph("code-bounds")
    for limits, message in (
        ({"files": 3}, "exceeds 3 source files"),
        ({"entities": 10}, "exceeds 10 entities"),
        (CodeLimits(relations=10), "exceeds 10 relations"),
    ):
        with pytest.raises(ValidationError, match=message):
            run(g.code.index(str(FIXTURE), limits=limits))
    assert entity_ids(g) == set()


def test_several_roots_form_one_graph_with_prefixed_paths(tmp_path):
    first, second = tmp_path / "a" / "app", tmp_path / "b" / "tools"
    for root, name in ((first, "main"), (second, "cli")):
        root.mkdir(parents=True)
        (root / f"{name}.py").write_text(f"def {name}():\n    return 1\n", "utf-8")
    g = fresh_graph("code-roots")
    result = run(g.code.index([first, str(second)]))
    assert result.roots == [os.path.realpath(first), os.path.realpath(second)]
    assert [f.path for f in result.files] == ["app/main.py", "tools/cli.py"]
    assert {"function:app/main.py:main", "function:tools/cli.py:cli"} <= entity_ids(g)
    with pytest.raises(ValidationError, match="unknown language 'pyton'; did you mean 'python'"):
        run(g.code.index(first, languages=["pyton"]))
    with pytest.raises(ValidationError, match="languages must be a list of strings, got str"):
        run(g.code.index(first, languages="python"))


def test_neighbors_and_find_path_walk_the_code_graph():
    g = fresh_graph("code-walk")
    run(g.code.index(str(FIXTURE)))
    near = run(g.neighbors("file:app/main.py", direction="out", depth=2))
    reached = {n.entity.id for n in near.neighbors}
    assert {"class:app/main.py:service", "method:app/main.py:service.run", "module:python:os"} <= reached
    path = run(g.find_path("file:app/main.py", "callsite:app/main.py:user.greet", direction="out"))
    assert path.found
    assert [step.relation.type for step in path.steps] == ["CONTAINS", "CONTAINS", "CALL_SITE"]
    modules = run(g.neighbors("file:web/index.ts", direction="out", types=["USES_MODULE"]))
    assert {n.entity.id for n in modules.neighbors} == {"module:javascript:web/view", "module:javascript:node:path"}
