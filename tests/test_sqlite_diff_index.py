import hashlib
import json
import sqlite3
import time
from datetime import datetime, timedelta, timezone

import pytest
from helpers import run

from selfgraph import SelfGraph, SQLiteStore, StoreError, _ops
from selfgraph.stores import sqlite

INDEXES = {"nodes_changed_v1", "edges_changed_v1"}


def open_graph(path, **kwargs):
    return SelfGraph(store=SQLiteStore(str(path), **kwargs), extraction="off")


def indexes(path):
    conn = sqlite3.connect(path)
    rows = conn.execute("SELECT name, sql FROM sqlite_master WHERE name GLOB '*_changed_v*'").fetchall()
    conn.close()
    return dict(rows)


def facts(a, b, **more):
    people = [{"type": "Person", "name": name} for name in (a, b)]
    knows = {"from_entity": f"person:{a}", "type": "KNOWS", "to_entity": f"person:{b}"}
    return {"entities": people, "relations": [knows], **more}


def load(g):
    people = [{"type": "Person", "name": f"old{i}"} for i in range(120)]
    knows = [
        {"from_entity": f"person:old{i}", "type": "KNOWS", "to_entity": f"person:old{i + 1}"} for i in range(0, 119, 2)
    ]
    run(g.insert.facts({"entities": people, "relations": knows}, source_id="old"))


def write(g):
    """Change one thing of each kind a diff shows. @return (list[datetime]): a time before each change."""
    times = []

    def at(call):
        times.append(datetime.now(timezone.utc))
        return run(call)

    for a, b in zip(("ann", "cy", "eve", "gus", "ida"), ("bob", "dee", "fay", "hal", "jo"), strict=True):
        at(g.insert.facts(facts(a, b), source_id=f"s{a}"))
    likes = {"subject_entity": "person:ann", "key": "likes", "value_entity": "person:cy"}
    decision = {"title": "Go", "actor_entity": "person:ann"}
    at(g.insert.facts(facts("ann", "cy", preferences=[likes], decisions=[decision]), source_id="more"))
    rids = {r.from_entity: r.id for r in run(g.relations.list(limit=500)).items if r.to_entity != "person:cy"}
    at(g.entities.update("person:bob", properties={"age": 4}))
    at(g.relations.update(rids["person:cy"], set_properties={"since": 2020}))
    at(g.relations.certify(rids["person:eve"], by="ann"))
    at(g.relations.end(rids["person:gus"], at=datetime.now(timezone.utc) + timedelta(days=9)))
    at(g.entities.merge("person:ida", "person:jo"))
    at(g.relations.uncertify(rids["person:eve"]))
    at(g.entities.unmerge(run(g.entities.merges("person:ida")).items[0].id))
    at(g.sources.erase("seve"))
    at(g.entities.delete("person:dee"))
    at(g.preferences.update(run(g.preferences.list()).items[0].id, strength=0.5))
    at(g.decisions.update(run(g.decisions.list()).items[0].id, status="reversed"))
    return [*times, datetime.now(timezone.utc)]


def answers(g, times, until):
    found = []
    for since in times:
        for options in ({}, {"entity": "person:ann"}, {"limit": 3}):
            try:
                found.append(run(g.diff(since, until, **options)).model_dump())
            except StoreError as exc:
                found.append((exc.code, str(exc)))
    return found


@pytest.mark.parametrize("nodes", ["", " WITHOUT ROWID"], ids=["new file", "file of 0.4.0"])
def test_a_diff_reads_only_what_changed_and_gives_what_a_full_read_gives(tmp_path, monkeypatch, nodes):
    path = tmp_path / "g.sqlite"
    with sqlite3.connect(path) as conn:
        conn.execute(sqlite._SCHEMA[0] + nodes)
    conn.close()
    g = open_graph(path)
    load(g)
    assert not indexes(path)
    first = datetime.now(timezone.utc)
    run(g.diff(first))
    assert indexes(path).keys() == INDEXES
    times = [first, *write(g)]
    scans, scan = [], _ops.scan_nodes
    monkeypatch.setattr(_ops, "scan_nodes", lambda *args: scans.append(args) or scan(*args))
    until = datetime.now(timezone.utc)
    indexed = answers(g, times, until)
    assert scans == []
    g.store.changed_since = None
    assert indexed == answers(g, times, until)
    assert scans
    del g.store.changed_since
    scans.clear()
    assert len(run(g.diff("2020-01-01")).entities_created) > 120
    assert scans
    run(g.close())
    again = open_graph(path, read_only=True)
    assert answers(again, times, until) == indexed
    run(again.close())


ODD = {
    "Z": lambda at: at.isoformat().replace("+00:00", "Z"),
    "no fraction": lambda at: at.replace(microsecond=0).isoformat(),
    "an offset": lambda at: at.astimezone(timezone(timedelta(hours=5, minutes=30))).isoformat(),
    "no offset": lambda at: at.replace(tzinfo=None).isoformat(),
}


@pytest.mark.parametrize("form", ODD)
def test_a_diff_finds_rows_whose_times_another_program_wrote_in_another_form(tmp_path, form):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    load(g)
    since = datetime.now(timezone.utc)
    run(g.diff(since))
    stamp = ODD[form](since + timedelta(seconds=90))
    conn = sqlite3.connect(path, isolation_level=None)
    for table, where in (("nodes", "id IN ('person:old0', 'person:old1')"), ("edges", "from_id = 'person:old0'")):
        conn.execute(f"UPDATE {table} SET doc = json_set(doc, '$.created_at', ?) WHERE {where}", (stamp,))
    until = since + timedelta(hours=1)
    found = run(g.diff(since, until))
    assert (len(found.entities_created), len(found.relations_added)) == (2, 1)
    assert conn.execute("SELECT 1 FROM sqlite_master WHERE name = 'nodes_changed_v1'").fetchone()
    conn.close()
    assert not run(g.diff(until, until + timedelta(hours=1))).entities_created
    g.store.changed_since = None
    assert found == run(g.diff(since, until))
    run(g.close())


@pytest.mark.parametrize(
    "broken",
    [
        '{"id": 1',
        "[]",
        {"properties_json": "{oops"},
        {"created_at": "yesterday"},
        {"certifications_json": "nope"},
        "target_id",
    ],
)
def test_a_broken_row_stops_no_write_and_fails_a_diff_as_a_full_read_does(tmp_path, broken):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    run(g.insert.facts(facts("ann", "bob"), source_id="old"))
    since = datetime.now(timezone.utc)
    run(g.entities.delete(run(g.entities.create("Cy", "Person")).id))
    run(g.diff(since))
    conn = sqlite3.connect(path, isolation_level=None)
    table, row = ("nodes", "label = 'Tombstone'") if broken == "target_id" else ("edges", "etype = 'KNOWS'")
    ((doc,),) = conn.execute(f"SELECT doc FROM {table} WHERE {row}")
    text = broken if isinstance(broken, str) else json.dumps({**json.loads(doc), **broken})
    text = doc.replace("target_id", "gone") if broken == "target_id" else text
    conn.execute(f"UPDATE {table} SET doc = ? WHERE {row}", (text,))
    conn.close()

    def answer():
        try:
            return run(g.diff(since, since + timedelta(hours=1))).model_dump()
        except Exception as exc:  # noqa: BLE001
            return type(exc), str(exc)

    indexed = answer()
    assert indexes(path).keys() == INDEXES
    g.store.changed_since = None
    assert indexed == answer()
    assert isinstance(indexed, tuple)
    run(g.close())


def test_building_the_diff_index_never_waits_or_fails_a_diff(tmp_path, monkeypatch):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    run(g.insert.facts(facts("ann", "bob"), source_id="old"))
    writer = sqlite3.connect(path, isolation_level=None)
    writer.execute("BEGIN IMMEDIATE")
    start = time.monotonic()
    found = run(g.diff("2020-01-01", "2100-01-01"))
    assert time.monotonic() - start < 2 and len(found.entities_created) == 2
    assert not indexes(path)
    writer.execute("ROLLBACK")
    writer.close()
    reader = open_graph(path, read_only=True)
    assert run(reader.diff("2020-01-01", "2100-01-01")) == found
    run(reader.close())

    async def inside():
        async with g.store.transaction():
            return await g.diff("2020-01-01", "2100-01-01")

    assert run(inside()) == found
    monkeypatch.setattr(sqlite, "_MOST_INDEXED", 1)
    assert run(g.diff("2020-01-01", "2100-01-01")) == found
    assert not indexes(path)
    monkeypatch.undo()
    assert run(g.diff("2020-01-01", "2100-01-01")) == found
    assert indexes(path).keys() == INDEXES
    monkeypatch.setattr(sqlite, "_MOST_CHANGED", 1)
    assert run(g.diff("2020-01-01", "2100-01-01")) == found
    run(g.close())


def test_both_sdks_build_the_same_diff_index(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    run(g.diff("2020-01-01"))
    run(g.close())
    assert {name: hashlib.sha256(sql.encode()).hexdigest()[:16] for name, sql in indexes(path).items()} == {
        "nodes_changed_v1": "a9f4edb0f4eec4b8",
        "edges_changed_v1": "f68b920e7ff7bd07",
    }
