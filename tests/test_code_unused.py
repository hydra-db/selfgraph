from pathlib import Path

import pytest
from helpers import cli, fresh_graph, make_store, mcp_session, run, unique_ns

from selfgraph import SyncSelfGraph
from selfgraph.code._parse import available
from selfgraph.code._unused import _called

FIXTURES = Path(__file__).parent / "fixtures"
APP = str(FIXTURES / "code-unused")
DEAD = "function:app.py:_dead"
HANDLERS = ["function:app.py:add_user", "function:app.py:get_user"]
DROP = "method:store.py:store._drop"
ENDPOINTS = [("endpoint:get-/users/{id}", HANDLERS[1], 1), ("endpoint:post-/users", HANDLERS[0], 2)]

needs_python = pytest.mark.skipif(not available("python"), reason="needs the Python grammar")


def indexed(prefix):
    g = fresh_graph(prefix)
    run(g.code.index(APP, languages=["python"]))
    return g


def ids(result):
    return [u.entity.id for u in result.unused]


def reached(result):
    return [(e.endpoint.id, e.handler.id, e.distance) for e in result.endpoints]


@needs_python
def test_a_resolved_call_of_another_name_hides_no_unresolved_call_on_its_line(tmp_path):
    (tmp_path / "a.py").write_text("from b import save as alias\n\n\ndef go(o):\n    alias(); o.save(); o.save()\n")
    (tmp_path / "b.py").write_text("def save():\n    pass\n\n\nclass Store:\n    def save(self):\n        pass\n")
    g = fresh_graph("unused-alias")
    run(g.code.index(str(tmp_path)))
    found = {u.entity.id: u.unresolved_calls for u in run(g.code.unused()).unused}
    assert found == {"function:a.py:go": 0, "method:b.py:store.save": 2}
    (tmp_path / "a.py").write_text("from b import Store\n\n\ndef go(o: Store):\n    o.save(); o.save()\n")
    (tmp_path / "b.py").write_text("def save():\n    pass\n\n\nclass Store:\n    def save(self):\n        pass\n")
    run(g.code.index(str(tmp_path)))
    found = {u.entity.id: u.unresolved_calls for u in run(g.code.unused()).unused}
    assert found == {"function:a.py:go": 0, "function:b.py:save": 0}


@needs_python
def test_unused_follows_an_edit(tmp_path):
    source = tmp_path / "m.py"
    source.write_text('__all__ = ["a"]\n\n\ndef a():\n    b()\n\n\ndef b():\n    pass\n\n\ndef gone():\n    pass\n')
    g = fresh_graph("unused-edit")
    run(g.code.index(str(tmp_path)))
    assert ids(run(g.code.unused(skip_exported=True))) == ["function:m.py:gone"]
    source.write_text("__all__ = []\n\n\ndef a():\n    pass\n\n\ndef b():\n    pass\n")
    run(g.code.index(str(tmp_path)))
    assert ids(run(g.code.unused(skip_exported=True))) == ["function:m.py:a", "function:m.py:b"]


@needs_python
def test_unused_and_endpoints_from_the_sync_client_cli_and_mcp(capsys):
    with SyncSelfGraph(make_store(), namespace=unique_ns("unused-sync")) as s:
        s.code.index(APP, languages=["python"])
        assert ids(s.code.unused(skip_exported=True)) == [DEAD, DROP]
        assert reached(s.code.endpoints("function:store.py:load")) == ENDPOINTS
    g = indexed("unused-cli")
    out = cli(g, ["code", "unused", "--skip-handlers", "--skip-tests", "--skip-exported", "--limit", "1"], capsys)
    assert ([u["entity"]["id"] for u in out["unused"]], out["truncated"]) == ([DEAD], True)
    out = cli(g, ["code", "endpoints", "function:store.py:load", "--limit", "1"], capsys)
    assert ([e["distance"] for e in out["endpoints"]], out["truncated"]) == ([1], True)
    with mcp_session("unused-mcp") as srv:
        run(run(srv._graph_handle()).code.index(APP, languages=["python"]))
        found = run(srv.code_unused(skip_exported=True))
        assert [u["entity"]["id"] for u in found["unused"]] == [DEAD, DROP]
        assert run(srv.code_endpoints(HANDLERS[1]))["endpoints"][0]["distance"] == 0
        for name in ("code_unused", "code_endpoints"):
            assert srv._annotations(name) == {"readOnlyHint": True, "openWorldHint": False}


@pytest.mark.parametrize(
    ("callee", "name"),
    [
        ("self.store.save", "save"),
        ("p->run", "run"),
        ("Vec::<u8>::new", "new"),
        ("xs.iter().collect::<Vec<u8>>", "collect"),
        ("\\App\\boot", "boot"),
        ("fetch().then", "then"),
        ("obj:method", "method"),
        ("s.save::<fn(u8) -> u8>", "save"),
    ],
)
def test_the_last_name_of_a_callee(callee, name):
    assert _called(callee) == name
