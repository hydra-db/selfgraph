import hashlib
import sqlite3
import sys
from contextlib import closing

import pytest
from helpers import run

from selfgraph import SelfGraph, SQLiteStore, StoreError
from selfgraph.stores import sqlite


def open_graph(path, **kwargs):
    return SelfGraph(store=SQLiteStore(str(path), **kwargs), extraction="off")


def load(g):
    people = [{"type": "Person", "name": name} for name in ("ann", "bob", "cy", "dee", "eve", "fay")]
    knows = {"id": "relation:k", "from_entity": "person:ann", "type": "KNOWS", "to_entity": "person:bob"}
    likes = [
        {"subject_entity": a, "key": "likes", "value_entity": "person:cy", "about_entity": b}
        for a, b in (("person:ann", "person:dee"), ("person:bob", "person:eve"), ("person:dee", "person:ann"))
    ]
    decision = {"title": "Go", "actor_entity": "person:ann", "outcome_entity": "person:bob", "steps": ["relation:k"]}
    facts = {"entities": people, "relations": [knows], "preferences": likes, "decisions": [decision]}
    run(g.insert.facts(facts, source_id="a"))
    run(g.insert.sync({"z.md": "hello"}, folder="q"))
    for eid, mark in (("person:eve", "merge_to"), ("person:fay", "retype_to")):
        row = run(g.store.get_node(g.namespace, "Entity", eid))
        run(g.store.upsert_node(g.namespace, "Entity", eid, {**row, mark: "person:ann"}))


def reads(g):
    """Filter on each field that has an index. @return (dict[str, list]): the rows found by index name."""
    wanted = ["person:ann", "person:bob", "person:dee", "q"]
    found = {}
    for name, label in sqlite._RARE.items():
        key = name[6:]
        if name.startswith("nodes"):
            any_of = run(g.store.match_nodes(g.namespace, label, any_of={key: wanted}))
            found[name] = [any_of, *(run(g.store.match_nodes(g.namespace, label, equals={key: v})) for v in wanted)]
        else:
            found[name] = [
                run(g.store.match_edges(g.namespace, from_label="Profile", equals={key: v, "key": "likes"}))
                for v in wanted
            ]
    return found


def indexes(path):
    with closing(sqlite3.connect(path)) as conn:
        rows = conn.execute("SELECT name, sql FROM sqlite_master WHERE type = 'index'").fetchall()
    return {name: sql for name, sql in rows if name in sqlite._RARE}


def drop_indexes(path):
    with closing(sqlite3.connect(path)) as conn:
        for name in sqlite._RARE:
            conn.execute(f"DROP INDEX {name}")


@pytest.mark.parametrize("earlier", [False, True], ids=["new file", "file of 0.4.0"])
def test_a_filter_on_a_rare_field_reads_its_index_and_finds_what_a_scan_finds(tmp_path, earlier):
    path = tmp_path / "g.sqlite"
    if earlier:
        with closing(sqlite3.connect(path)) as conn:
            conn.execute(f"{sqlite._SCHEMA[0]} WITHOUT ROWID")
    g = open_graph(path)
    load(g)
    assert indexes(path).keys() == (set() if earlier else sqlite._RARE.keys())
    fetch, used = g.store._fetch, set()

    def recorded(sql, params=()):
        used.update(name for name in sqlite._RARE if f"INDEXED BY {name} " in sql)
        return fetch(sql, params)

    g.store._fetch = recorded
    indexed = reads(g)
    assert used == indexes(path).keys() == sqlite._RARE.keys()
    assert all(any(rows) for name, rows in indexed.items() if name != "nodes_ref")
    g.store._rare_index = lambda name: False
    assert reads(g) == indexed
    run(g.close())


def test_an_earlier_file_gets_an_index_when_a_read_needs_it_and_never_waits_for_it(tmp_path, monkeypatch):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    load(g)
    found = reads(g)
    run(g.close())
    drop_indexes(path)
    reader = open_graph(path, read_only=True)
    assert reads(reader) == found
    run(reader.close())
    g = open_graph(path)
    run(g.store.initialize())
    assert not indexes(path)
    with closing(sqlite3.connect(path, isolation_level=None)) as writer:
        writer.execute("BEGIN IMMEDIATE")
        assert reads(g) == found
        writer.execute("ROLLBACK")
    monkeypatch.setattr(sqlite, "_MOST_BYTES", 1)
    assert reads(g) == found
    assert not indexes(path)
    monkeypatch.undo()
    assert len(run(g.preferences.list(subject_entity="person:ann")).items) == 1
    assert indexes(path).keys() == {"edges_subject_entity"}

    async def undone():
        async with g.store.transaction():
            assert await g.store.match_nodes(g.namespace, "Entity", equals={"merge_to": "person:ann"})
            raise KeyError

    with pytest.raises(KeyError):
        run(undone())
    assert indexes(path).keys() == {"edges_subject_entity"}
    assert reads(g) == found
    assert indexes(path).keys() == sqlite._RARE.keys()
    run(g.close())


def test_a_row_with_broken_json_stops_no_write_and_fails_a_filter_as_a_scan_does(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    load(g)
    with closing(sqlite3.connect(path)) as conn:
        conn.execute("DROP INDEX nodes_source_id")
        conn.execute("DROP INDEX nodes_target_id")
        conn.execute("UPDATE nodes SET doc = '{' WHERE id = 'person:cy'")
        conn.execute("UPDATE edges SET doc = '{' WHERE json_extract(doc, '$.subject_entity') = 'person:bob'")
        conn.commit()

    def errors():
        found = []
        for call in (
            g.preferences.list(subject_entity="person:ann"),
            g.store.match_nodes(g.namespace, "Entity", equals={"merge_to": "person:nobody"}),
            g.store.match_nodes(g.namespace, "Entity", any_of={"retype_to": ["person:ann"]}),
        ):
            with pytest.raises(StoreError) as raised:
                run(call)
            found.append((raised.value.code, str(raised.value)))
        return found

    indexed = errors()
    assert indexes(path).keys() == sqlite._RARE.keys()
    assert len(run(g.store.match_nodes(g.namespace, "Source", equals={"sync_folder": "q"}))) == 1
    g.store._rare_index = lambda name: False
    assert errors() == indexed
    run(g.close())


def both_ways(g, call):
    """Run a read with and without the indexes. @return (list): the ids it finds, which must be the same."""
    assert all(map(g.store._rare_index, sqlite._RARE))
    found = []
    for way in (None, lambda name: False):
        if way is not None:
            g.store._rare_index = way
        found.append([row.get("id") or row["props"]["id"] for row in run(call())])
    del g.store._rare_index
    assert found[0] == found[1]
    return found[0]


def test_a_filter_finds_an_edge_of_any_type_that_holds_the_field(tmp_path):
    g = open_graph(tmp_path / "g.sqlite")
    load(g)
    store, ns = g.store, g.namespace
    props = {"id": "custom:1", "ns": ns, "revision": 1, "is_current": True, "subject_entity": "person:ann"}
    profile = run(store.match_nodes(ns, "Profile"))[0]["id"]
    run(store.create_edges(ns, "Profile", "Entity", [("CUSTOM", profile, "person:bob", props)]))
    run(
        store.create_edges(ns, "Entity", "Entity", [("CUSTOM", "person:bob", "person:cy", {**props, "id": "custom:2"})])
    )
    wanted = {"subject_entity": "person:ann"}
    assert "custom:1" in both_ways(g, lambda: store.match_edges(ns, from_label="Profile", equals=wanted))
    assert both_ways(g, lambda: store.match_edges(ns, from_label="Entity", equals=wanted)) == ["custom:2"]
    run(g.close())


def test_a_filter_binds_each_value_once(tmp_path):
    g = open_graph(tmp_path / "g.sqlite")
    load(g)
    if sys.version_info < (3, 11):
        pytest.skip("sqlite3 cannot lower the variable limit before Python 3.11")
    g.store._conn.setlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, 100)
    wanted = {"merge_to": ["person:ann", *map(str, range(95))]}
    assert both_ways(g, lambda: g.store.match_nodes(g.namespace, "Entity", any_of=wanted)) == ["person:eve"]
    run(g.close())


def test_a_page_before_a_broken_row_is_read_as_without_the_indexes(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    store, ns = g.store, g.namespace
    run(store.initialize())
    for name in ("a", "m", "z"):
        run(store.upsert_node(ns, "Profile", f"profile:{name}", {"id": f"profile:{name}", "ns": ns}))
        run(store.upsert_node(ns, "Entity", name, {"id": name, "ns": ns, "merge_to": "person:ann"}))
        edge = {"id": f"edge:{name}", "ns": ns, "revision": 1, "is_current": True, "subject_entity": "person:ann"}
        run(store.create_edges(ns, "Profile", "Entity", [("PREFERS", f"profile:{name}", name, edge)]))
    with closing(sqlite3.connect(path)) as conn:
        conn.execute("DROP INDEX nodes_source_id")
        conn.execute("DROP INDEX nodes_target_id")
        conn.execute("UPDATE nodes SET doc = '{' WHERE id = 'z'")
        conn.execute("UPDATE edges SET doc = '{' WHERE sid = 'edge:z'")
        conn.commit()
    page = {"from_label": "Profile", "equals": {"subject_entity": "person:ann"}, "limit": 1}
    assert both_ways(g, lambda: store.match_edges(ns, **page)) == ["edge:a"]
    first = {"equals": {"merge_to": "person:ann"}, "limit": 1}
    assert both_ways(g, lambda: store.match_nodes(ns, "Entity", **first)) == ["a"]
    run(g.close())


def test_both_sdks_build_the_same_rare_indexes(tmp_path):
    g = open_graph(tmp_path / "g.sqlite")
    run(g.store.initialize())
    run(g.close())
    text = "\n".join(indexes(tmp_path / "g.sqlite")[name] for name in sqlite._RARE)
    assert hashlib.sha256(text.encode()).hexdigest()[:16] == "712beb6cb18c5f67"
