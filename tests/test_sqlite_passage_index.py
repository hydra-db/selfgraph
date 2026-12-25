import json
import random
import sqlite3
import subprocess
import sys

import pytest
from helpers import run

from selfgraph import SelfGraph, SQLiteStore, retrieval

QUERIES = [
    "invoice retry policy",
    "Who owns the invoice retry?",
    "parseInvoiceLine error handling",
    "Zürich office",
    "日本語 の 検索",
    "nothing here matches zzz",
    "the of and",
]


def open_graph(path, **kwargs):
    return SelfGraph(store=SQLiteStore(str(path), **kwargs), namespace="words")


def answers(g):
    found = []
    for query in QUERIES:
        hits = run(g.search(query, kinds=["passage"], k=50)).hits
        found.append(([(h.id, h.score, h.matched, h.passage) for h in hits], run(g.retrieve(query)).context))
    return found


def assert_same_as_scan(g):
    indexed = answers(g)
    assert run(g.store.passage_index("words", ["invoice"])) is not None
    g.store.passage_index = None
    try:
        assert indexed == answers(g)
    finally:
        del g.store.passage_index


def words_in(path):
    conn = sqlite3.connect(path)
    try:
        return {w for (w,) in conn.execute("SELECT DISTINCT word FROM passage_words_v1")}
    finally:
        conn.close()


def load(g):
    pick = random.Random(3)
    vocabulary = [
        "invoice",
        "retry",
        "policy",
        "owner",
        "Mara",
        "Acme",
        "Zürich",
        "office",
        "parseInvoiceLine",
        "retryPolicy",
        "error",
        "日本語",
        "検索",
    ]
    for i in range(30):
        lines = [" ".join(pick.choices(vocabulary, k=9)) + "." for _ in range(4)]
        run(g.insert.text(f"# Part {i % 4}\n\n" + "\n".join(lines), source_id=f"s{i}", chunking="markdown"))
    for i in range(3):
        run(g.insert.text("The invoice retry policy is shared.", source_id=f"same{i}"))


def test_the_passage_index_ranks_like_a_scan_through_edits_and_erasure(tmp_path):
    g = open_graph(tmp_path / "g.sqlite")
    load(g)
    assert_same_as_scan(g)
    run(g.insert.text("Mara owns the invoice retry now.", source_id="s1", replace_source=True))
    run(g.sources.retire("s2"))
    assert_same_as_scan(g)
    run(g.sources.erase("s3"))
    run(g.insert.text("A new invoice error.", source_id="late"))
    assert_same_as_scan(g)
    run(g.close())


def test_erasing_a_source_takes_its_words_out_of_the_file(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    run(g.insert.text("the passphrase is xylophonequartz", source_id="secret"))
    run(g.insert.text("the invoice retry policy", source_id="kept"))
    run(g.search("passphrase", kinds=["passage"]))
    assert "xylophonequartz" in words_in(path)
    run(g.sources.erase("secret"))
    assert words_in(path) >= {"invoice", "retry"} and "xylophonequartz" not in words_in(path)
    run(g.close())
    assert b"xylophonequartz" not in b"".join(f.read_bytes() for f in tmp_path.iterdir())


_FRESH_PROCESS = """
import asyncio, json, sys
from selfgraph import SelfGraph, SQLiteStore, retrieval

counted, real = [], retrieval._count_passage
retrieval._count_passage = lambda *a: counted.append(a) or real(*a)


async def main():
    async with SelfGraph(store=SQLiteStore(sys.argv[1]), namespace="words") as g:
        hits = (await g.search("invoice retry", kinds=["passage"], k=50)).hits
        print(json.dumps([len(counted), [h.model_dump(mode="json") for h in hits]]))


asyncio.run(main())
"""


def test_a_new_process_searches_without_counting_any_passage_again(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    load(g)
    hits = [h.model_dump(mode="json") for h in run(g.search("invoice retry", kinds=["passage"], k=50)).hits]
    run(g.close())
    out = subprocess.run([sys.executable, "-c", _FRESH_PROCESS, str(path)], capture_output=True, text=True, check=True)
    assert hits
    assert json.loads(out.stdout) == [0, hits]


def test_retrieve_by_entity_id_counts_only_the_passages_of_its_sources(tmp_path, monkeypatch):
    g = open_graph(tmp_path / "g.sqlite")
    load(g)
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Nobody Known"}]}))
    run(g.insert.text("Ilse Brandt reads books.", source_id="ilse"))
    counted = []
    real = retrieval._count_passage
    monkeypatch.setattr(retrieval, "_count_passage", lambda *a: counted.append(a[1]) or real(*a))
    run(g.retrieve(entity_ids=["person:nobody-known"]))
    assert counted == []
    assert "reads books" in run(g.retrieve(entity_ids=["thing:ilse-brandt"], depth=0)).context
    assert counted == ["Ilse Brandt reads books."]
    run(g.close())


def test_a_passage_whose_link_is_deleted_is_no_longer_found(tmp_path):
    g = open_graph(tmp_path / "g.sqlite")
    version = run(g.insert.text("the invoice retry policy", source_id="kept")).source_version
    assert run(g.search("invoice", kinds=["passage"])).hits
    (link,) = run(g.store.match_edges("words", from_label="SourceVersion", to_label="Chunk", from_id=version))
    run(g.store.delete_edges("words", link["props"]["id"]))
    assert_same_as_scan(g)
    assert run(g.search("invoice", kinds=["passage"])).hits == []
    run(g.close())


def test_a_chunk_deleted_by_an_older_release_takes_its_words_along(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    run(g.insert.text("the passphrase is xylophonequartz", source_id="secret"))
    run(g.search("passphrase", kinds=["passage"]))
    run(g.close())
    assert "xylophonequartz" in words_in(path)
    conn = sqlite3.connect(path)
    conn.execute("DELETE FROM nodes WHERE label = 'Chunk'")
    conn.commit()
    conn.close()
    assert words_in(path) == set()


def test_erasing_one_source_reads_only_its_own_words(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    load(g)
    run(g.search("invoice", kinds=["passage"]))
    run(g.close())
    conn = sqlite3.connect(path)
    (trigger,) = conn.execute("SELECT sql FROM sqlite_master WHERE name = 'passage_chunks_v1_delete'").fetchone()
    steps = trigger.partition("BEGIN ")[2].removesuffix("; END").split("; ")
    plans = [
        row[3]
        for step in steps
        for row in conn.execute("EXPLAIN QUERY PLAN " + step.replace("OLD.ns", "'words'").replace("OLD.id", "'x'"))
    ]
    conn.close()
    assert len(steps) == 4
    assert plans and not [p for p in plans if p.startswith("SCAN") and "VIRTUAL TABLE" not in p]


def test_a_search_reads_only_the_words_of_its_own_current_passages(tmp_path):
    path = tmp_path / "g.sqlite"
    other = SelfGraph(store=SQLiteStore(str(path)), namespace="other")
    for i in range(20):
        run(other.insert.text(f"invoice number {i}", source_id=f"o{i}"))
    run(other.search("invoice", kinds=["passage"]))
    run(other.close())
    g = open_graph(path)
    for i in range(5):
        run(g.insert.text(f"the invoice, edition {i}", source_id="edited", replace_source=True))
    run(g.search("invoice", kinds=["passage"]))
    fetch, read = g.store._fetch, []

    def counted(sql, params=()):
        rows = fetch(sql, params)
        read.extend(rows if "FROM passage_words_v1" in sql else [])
        return rows

    g.store._fetch = counted
    assert len(run(g.search("invoice", kinds=["passage"])).hits) == 1
    assert len(read) == 1
    run(g.close())


def test_a_file_without_the_passage_index_gets_one_on_open(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    load(g)
    before = answers(g)
    run(g.close())
    conn = sqlite3.connect(path)
    names = conn.execute(
        "SELECT type, name FROM sqlite_master WHERE name GLOB 'passage_*_v1*' AND type <> 'index'"
    ).fetchall()
    for kind, name in sorted(names, reverse=True):
        conn.execute(f"DROP {kind} IF EXISTS {name}")
    conn.close()
    g = open_graph(path, read_only=True)
    assert run(g.store.passage_index("words", ["invoice"])) is None
    assert answers(g) == before
    run(g.close())
    g = open_graph(path)
    assert answers(g) == before
    assert_same_as_scan(g)
    run(g.close())


def test_each_passage_is_indexed_once(tmp_path, monkeypatch):
    g = open_graph(tmp_path / "g.sqlite")
    load(g)
    counted = []
    real = retrieval._count_passage
    monkeypatch.setattr(retrieval, "_count_passage", lambda *a: counted.append(a) or real(*a))
    run(g.search("invoice", kinds=["passage"]))
    chunks = len(run(g.store.match_nodes("words", "Chunk")))
    assert len(counted) == chunks
    run(g.search("retry", kinds=["passage"]))
    run(g.retrieve("Who owns the invoice?"))
    run(g.insert.text("One more invoice.", source_id="more"))
    run(g.search("invoice", kinds=["passage"]))
    assert len(counted) == chunks + 1
    run(g.close())


@pytest.mark.parametrize("moment", ["2030-01-01T00:00:00Z", "2020-01-01T00:00:00Z"])
def test_a_read_at_a_time_scans_the_passages(tmp_path, moment):
    g = open_graph(tmp_path / "g.sqlite")
    load(g)
    indexed = run(g.search("invoice", kinds=["passage"], as_of=moment))
    g.store.passage_index = None
    assert indexed == run(g.search("invoice", kinds=["passage"], as_of=moment))
    del g.store.passage_index
    run(g.close())
