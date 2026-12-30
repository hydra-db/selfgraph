import time
from datetime import datetime, timezone

import pytest
from helpers import fresh_graph, kuzu_main, run

from selfgraph import Entity, NeighborsResult, PathResult, Relation, neighbors_dot, neighbors_mermaid
from selfgraph.cli import _diagram_export, _mermaid_note, _view_graph, build_parser, dispatch, main
from selfgraph.errors import ValidationError

T = datetime(2025, 1, 1, tzinfo=timezone.utc)
FACTS = {
    "entities": [
        {"type": "Person", "name": "Ada"},
        {"type": "Person", "name": "Bob"},
        {"type": "Machine", "name": "Engine"},
    ],
    "relations": [
        {"id": "relation:built", "from_entity": "person:ada", "type": "BUILT", "to_entity": "machine:engine"},
        {"id": "relation:knows", "from_entity": "person:bob", "type": "KNOWS", "to_entity": "person:ada"},
    ],
}
NEAR_MERMAID = 'flowchart LR\n    n0["Engine (Machine)"]\n    n1["Ada (Person)"]\n    n2["Bob (Person)"]\n    n1 -->|"BUILT"| n0\n    n2 -->|"KNOWS"| n1\n    classDef start stroke-width:3px\n    class n1 start'
NEAR_DOT = 'digraph {\n    "n0" [label="Engine (Machine)"];\n    "n1" [label="Ada (Person)", style=bold];\n    "n2" [label="Bob (Person)"];\n    "n1" -> "n0" [label="BUILT"];\n    "n2" -> "n1" [label="KNOWS"];\n}'
PATH_MERMAID = 'flowchart LR\n    n0["Engine (Machine)"]\n    n1["Ada (Person)"]\n    n2["Bob (Person)"]\n    n1 -->|"BUILT"| n0\n    n2 -->|"KNOWS"| n1\n    classDef start stroke-width:3px\n    class n2 start\n    classDef finish stroke-width:3px,stroke-dasharray:5 5\n    class n0 finish'
PATH_DOT = 'digraph {\n    "n0" [label="Engine (Machine)", peripheries=2];\n    "n1" [label="Ada (Person)"];\n    "n2" [label="Bob (Person)", style=bold];\n    "n1" -> "n0" [label="BUILT"];\n    "n2" -> "n1" [label="KNOWS"];\n}'


def entity(eid, name, etype="Thing"):
    return Entity(id=eid, type=etype, name=name, created_at=T, updated_at=T)


def graph():
    g = fresh_graph("diagram")
    run(g.insert.facts(FACTS))
    return g


def printed(g, argv, capsys):
    run(dispatch(g, build_parser().parse_args(argv)))
    return capsys.readouterr().out


def test_neighbors_and_path_render_mermaid_and_dot_with_cut_and_empty_states():
    g = graph()
    near = run(g.neighbors("person:ada"))
    assert (neighbors_mermaid(near), neighbors_dot(near)) == (NEAR_MERMAID, NEAR_DOT)
    cut_near = near.model_copy(update={"truncated": True})
    cut = "truncated: the walk was cut short, so some nodes and relations are missing"
    assert neighbors_mermaid(cut_near).splitlines()[1] == f"    %% {cut}"
    assert neighbors_dot(cut_near).splitlines()[1] == f"    // {cut}"

    path = run(g.find_path("person:bob", "machine:engine"))
    assert (neighbors_mermaid(path), neighbors_dot(path)) == (PATH_MERMAID, PATH_DOT)
    lost = run(g.find_path("machine:engine", "person:bob", direction="out"))
    assert lost.found is False
    assert neighbors_mermaid(lost).splitlines()[:2] == ["flowchart LR", "    %% no path was found"]
    assert neighbors_dot(lost).splitlines()[:4] == [
        "digraph {",
        "    // no path was found",
        '    "n0" [label="Engine (Machine)", style=bold];',
        '    "n1" [label="Bob (Person)", peripheries=2];',
    ]

    start = entity("thing:a", "a")
    stray = Relation(
        id="relation:x",
        revision=1,
        from_entity="thing:a",
        type="LINKS",
        to_entity="thing:z",
        created_at=T,
        is_current=True,
    )
    empty = NeighborsResult(start=start, relations=[stray])
    assert (
        neighbors_mermaid(empty)
        == 'flowchart LR\n    n0["a (Thing)"]\n    classDef start stroke-width:3px\n    class n0 start'
    )
    assert neighbors_dot(empty) == 'digraph {\n    "n0" [label="a (Thing)", style=bold];\n}'
    assert (
        neighbors_dot(PathResult(start=start, end=start, found=True))
        == 'digraph {\n    "n0" [label="a (Thing)", style=bold, peripheries=2];\n}'
    )


def test_labels_escape_quotes_brackets_newlines_bidi_and_keep_unicode():
    odd = entity("thing:odd", 'A "q" [b] (c) {d} | #1 <i> & `t` \\ x\ny\rz')
    uni = entity("thing:uni", "Zoë 東京 🚀")
    rel = Relation(
        id="relation:r",
        revision=1,
        from_entity="thing:odd",
        type="SEES",
        to_entity="thing:uni",
        created_at=T,
        is_current=True,
    )
    result = NeighborsResult(start=odd, relations=[rel], neighbors=[{"entity": uni, "distance": 1}])
    assert neighbors_mermaid(result).splitlines()[1:3] == [
        '    n0["A #34;q#34; #91;b#93; #40;c#41; #123;d#125; #124; #35;1 #60;i#62; #38; #96;t#96; \\ x#10;y#13;z (Thing)"]',
        '    n1["Zoë 東京 🚀 (Thing)"]',
    ]
    assert neighbors_dot(result).splitlines()[1:3] == [
        '    "n0" [label="A \\"q\\" [b] (c) {d} | #1 <i> & `t` \\\\ x\\ny\\rz (Thing)", style=bold];',
        '    "n1" [label="Zoë 東京 🚀 (Thing)"];',
    ]
    hidden = NeighborsResult(start=entity("thing:h", "abc\u202edef\u200bg 👩\u200d💻"), relations=[])
    assert neighbors_mermaid(hidden).splitlines()[1] == '    n0["abc#8238;def#8203;g 👩\u200d💻 (Thing)"]'
    assert (
        neighbors_dot(hidden).splitlines()[1]
        == '    "n0" [label="abc\\\\u202edef\\\\u200bg 👩\u200d💻 (Thing)", style=bold];'
    )


@pytest.mark.parametrize("draw", [neighbors_mermaid, neighbors_dot])
def test_diagrams_refuse_a_retrieve_result(draw):
    with pytest.raises(ValidationError, match="^a diagram needs a neighbors or find_path result, got ") as caught:
        draw(run(graph().retrieve("Ada")))
    assert caught.value.field == "result"


def test_cli_neighbors_path_export_formats_notes_and_validation_errors(capsys, tmp_path):
    g = graph()
    assert printed(g, ["neighbors", "person:ada", "--format", "mermaid"], capsys) == NEAR_MERMAID + "\n"
    assert printed(g, ["neighbors", "person:ada", "--format", "dot"], capsys) == NEAR_DOT + "\n"
    assert '"start": {' in printed(g, ["neighbors", "person:ada"], capsys)
    path = ["path", "person:bob", "machine:engine"]
    assert printed(g, [*path, "--format", "mermaid"], capsys) == PATH_MERMAID + "\n"
    assert printed(g, [*path, "--format", "dot"], capsys) == PATH_DOT + "\n"
    assert '"found": true' in printed(g, path, capsys)

    for command in (["neighbors", "thing:a"], ["path", "thing:a", "thing:b"]):
        assert kuzu_main(tmp_path, *command, "--format", "svg") == 2
        err = capsys.readouterr().err
        assert (
            err.startswith("error[invalid_argument]: --format got 'svg'; choose from json, mermaid, dot")
            and "field: format" in err
        )

    assert "Engine (Machine)" in printed(g, ["export", "mermaid"], capsys)
    assert printed(g, ["export", "dot"], capsys).startswith("digraph {")
    typed = printed(g, ["export", "mermaid", "-", "--type", "Person", "--depth", "1", "--max-nodes", "2"], capsys)
    assert "Ada (Person)" in typed and "Bob (Person)" in typed and "Engine (Machine)" not in typed
    assert "Ada (Person)" in printed(g, ["export", "dot", "-", "--query", "Ada", "--depth", "1"], capsys)
    assert printed(g, ["export", "dot", "-", "--type", "UnknownType"], capsys) == "digraph {\n}\n"
    empty = fresh_graph("diagram-empty")
    assert printed(empty, ["export", "mermaid"], capsys) == "flowchart LR\n"

    args = build_parser().parse_args(["export", "mermaid"])
    text = "flowchart LR\n" + "\n".join(f'    n0 -->|"R"| n{i}' for i in range(501))
    assert _mermaid_note(args, text, "--max-nodes") == text
    assert "501 edges and Mermaid draws at most 500" in capsys.readouterr().err
    _mermaid_note(args, text.rsplit("\n", 1)[0], "--max-nodes")
    assert capsys.readouterr().err == ""

    for argv, message, command in [
        (["export", "mermaid", "--max-nodes", "0"], "--max-nodes must be >= 1, got 0", "selfgraph export mermaid"),
        (["view", "--max-nodes", "0"], "--max-nodes must be >= 1, got 0", "selfgraph view"),
        (["export", "dot", "--query", ""], "query cannot be empty", "selfgraph export dot"),
        (["view", "--query", ""], "query cannot be empty", "selfgraph view"),
    ]:
        assert main(["--store", "sqlite", "--uri", ":memory:", *argv]) == 2
        err = capsys.readouterr().err
        assert err.startswith(f"error[invalid_argument]: {message}\n") and f"command: {command}\n" in err

    with pytest.raises(ValidationError, match="cannot write the diagram"):
        run(_diagram_export(g, build_parser().parse_args(["export", "mermaid", str(tmp_path)])))
    with pytest.raises(ValidationError, match="cannot write the graph view"):
        run(_view_graph(g, build_parser().parse_args(["view", "--out", str(tmp_path)])))


def test_html_view_embeds_evidence_escapes_script_tags_and_respects_history(tmp_path):
    g = fresh_graph("diagram-view")
    rich = {
        "entities": [{"type": "Person", "name": "Ada"}, {"type": "Machine", "name": "Engine"}],
        "relations": [
            {
                "id": "relation:built",
                "from_entity": "person:ada",
                "type": "BUILT",
                "to_entity": "machine:engine",
                "event_time": "2024-06-01T00:00:00Z",
                "evidence": [{"source_id": "src:1", "quote": "Ada built </script><p>Engine"}],
            }
        ],
        "preferences": [
            {"subject_entity": "person:ada", "stance": "preference", "key": "tool", "value_entity": "machine:engine"}
        ],
        "decisions": [
            {
                "title": "Ship Engine",
                "actor_entity": "person:ada",
                "outcome_entity": "machine:engine",
                "status": "reversed",
            }
        ],
    }
    run(g.insert.facts(rich))
    out = tmp_path / "view.html"
    run(dispatch(g, build_parser().parse_args(["view", "--out", str(out)])))
    html = out.read_text(encoding="utf-8")
    assert "</script><p>Engine" not in html and "Ada built \\u003c/script>\\u003cp>Engine" in html
    assert all(token in html for token in ("src:1", "typeColor", "viewBox", "marksOf", "record_evidence"))

    run(dispatch(fresh_graph("diagram-view-empty"), build_parser().parse_args(["view", "--out", str(out)])))
    assert "viewBox" in out.read_text(encoding="utf-8")

    hg = fresh_graph("diagram-history-evidence")
    notes = " ".join(f"word{i}" for i in range(300))
    facts = {"entities": [{"type": "Thing", "name": f"thing {i}", "properties": {"note": notes}} for i in range(30)]}
    run(hg.insert.facts(facts, source_id="src:early"))
    time.sleep(0.02)
    cutoff = datetime.now(timezone.utc).isoformat()
    time.sleep(0.02)
    run(hg.insert.facts(facts, source_id="src:late"))
    run(dispatch(hg, build_parser().parse_args(["view", "--out", str(out), "--known-at", cutoff])))
    html = out.read_text(encoding="utf-8")
    assert "src:early" in html and "src:late" not in html
    run(dispatch(hg, build_parser().parse_args(["view", "--out", str(out), "--known-at", "2000-01-01"])))
    assert "thing 0" not in out.read_text(encoding="utf-8")

    ag = fresh_graph("diagram-as-of-evidence")
    run(
        ag.insert.facts(
            {
                "entities": [{"type": "Person", "name": "Ada"}, {"type": "Machine", "name": "Engine"}],
                "relations": [
                    {
                        "from_entity": "person:ada",
                        "type": "BUILT",
                        "to_entity": "machine:engine",
                        "event_time": "2024-06-01T00:00:00Z",
                    }
                ],
            },
            source_id="src:now",
        )
    )
    run(dispatch(ag, build_parser().parse_args(["view", "--out", str(out), "--as-of", "2024-07-01"])))
    html = out.read_text(encoding="utf-8")
    assert "Ada" in html and "src:now" not in html
