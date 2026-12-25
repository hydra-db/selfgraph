import pytest
from helpers import fresh_graph, run

from selfgraph import SelfGraph, SQLiteStore, retrieval

FILLER = "The committee met to discuss budgets, parking, lunch menus, and a long list of other small matters."


def quoted_sources(g, query, **options):
    records = run(g.retrieve(query, **options)).context_records
    versions = {v["id"]: v["source_id"] for v in run(g.store.match_nodes(g.namespace, "SourceVersion"))}
    return [versions[r.id.split(":chunk:")[0]] for r in records if r.kind == "passage"]


@pytest.fixture
def library():
    g = fresh_graph("linked")
    run(g.insert.text("The film Night Harbor was directed by Ilse Brandt.", source_id="film"))
    run(g.insert.text("Ilse Brandt grew up near the coast and studied in Tromso.", source_id="director"))
    for i in range(30):
        run(g.insert.text(f"A film about topic {i} was shown. {FILLER}", source_id=f"film-{i}"))
    yield g
    run(g.close())


@pytest.mark.parametrize("scan", [False, True])
def test_retrieve_follows_a_name_from_the_best_passage_to_the_next(library, scan):
    if scan:
        library.store.passage_index = None
    found = quoted_sources(library, "Who made the film Night Harbor?")
    assert found[0] == "film"
    assert "director" in found[:5]


def test_a_name_many_passages_share_links_nothing():
    g = fresh_graph("common")
    run(g.insert.text("The film Night Harbor was shown by Acme and Ilse Brandt.", source_id="film"))
    run(g.insert.text("Ilse Brandt grew up near the coast.", source_id="director"))
    for i in range(70):
        run(g.insert.text(f"Acme sells item {i}. {FILLER}", source_id=f"item-{i}"))
    assert quoted_sources(g, "Night Harbor") == ["film", "director"]
    run(g.close())


def test_each_source_is_quoted_once_before_any_is_quoted_twice():
    g = fresh_graph("spread")
    long = "\n\n".join(f"Invoice retry policy, part {i}. " + FILLER * 8 for i in range(6))
    run(g.insert.text(long, source_id="long", chunk_size=200, chunk_overlap=0))
    run(g.insert.text("The invoice retry owner is on call.", source_id="short"))
    found = quoted_sources(g, "invoice retry policy", budget_tokens=4000)
    assert found.count("long") > 1
    assert set(found[:2]) == {"long", "short"}
    run(g.close())


def test_a_name_at_the_end_of_a_sentence_links():
    g = fresh_graph("sentence")
    run(g.insert.text("The film Night Harbor was directed by Ilse Brandt. Production began in May.", source_id="film"))
    run(g.insert.text("Ilse Brandt grew up near the coast.", source_id="director"))
    run(g.insert.text(FILLER, source_id="other"))
    assert quoted_sources(g, "Night Harbor") == ["film", "director"]
    run(g.close())


def test_a_corpus_over_the_passage_cache_is_read_again_for_the_same_answer(library, monkeypatch):
    library.store.passage_index = None
    expected = run(library.retrieve("Who made the film Night Harbor?")).context
    monkeypatch.setattr(retrieval, "_PASSAGE_CACHE", 5)
    retrieval._passage_docs.clear()
    assert run(library.retrieve("Who made the film Night Harbor?")).context == expected
    assert "director" in quoted_sources(library, "Who made the film Night Harbor?")[:5]
    assert len(retrieval._passage_docs) <= 5


def test_a_query_that_leads_to_no_names_reads_a_large_corpus_once(library, monkeypatch):
    library.store.passage_index = None
    monkeypatch.setattr(retrieval, "_PASSAGE_CACHE", 5)
    reads = []
    read = retrieval._PassageScan._read
    monkeypatch.setattr(retrieval._PassageScan, "_read", lambda scan: reads.append(scan) or read(scan))
    run(library.retrieve("zebra quilt"))
    assert len(reads) == 1


def test_the_word_index_reads_a_common_name_only_up_to_the_limit(tmp_path):
    path = str(tmp_path / "g.sqlite")
    other = SelfGraph(store=SQLiteStore(path), namespace="other")
    run(other.insert.text("Ilse Brandt lives elsewhere.", source_id="other"))
    run(other.search("Ilse", kinds=["passage"]))
    run(other.close())
    g = SelfGraph(store=SQLiteStore(path), namespace="here")
    for i in range(30):
        run(g.insert.text(f"Acme sells item {i}.", source_id=f"item-{i}"))
    for i in range(3):
        run(g.insert.text(f"Ilse Brandt, edition {i}.", source_id="edited", replace_source=True))
    run(g.search("Acme", kinds=["passage"]))
    acme, ilse, nobody = run(g.store.passage_holders("here", [["acme"], ["brandt", "ilse"], ["acme", "ilse"]], 5))
    assert (len(acme), len(ilse), nobody) == (6, 1, set())
    run(g.close())


def test_passages_take_the_space_of_relations_that_only_say_two_things_are_related():
    people = [{"type": "Person", "name": f"Person Number {i}"} for i in range(60)]
    ids = [f"person:person-number-{i}" for i in range(60)]
    for relation, properties, says_more in [
        ("RELATED_TO", {}, False),
        ("KNOWS", {}, True),
        ("RELATED_TO", {"since": 2020}, True),
    ]:
        g = fresh_graph("space")
        links = [
            {"from_entity": ids[0], "type": relation, "to_entity": other, "properties": properties} for other in ids[1:]
        ]
        run(g.insert.facts({"entities": people, "relations": links}))
        for i in range(12):
            run(g.insert.text(f"Person Number 0 wrote note {i}. {FILLER * 3}", source_id=f"note-{i}", facts={}))
        records = run(g.retrieve("Person Number 0 note", budget_tokens=1000)).context_records
        kinds = [r.kind for r in records]
        passages = kinds.count("passage")
        assert kinds[:passages] == ["passage"] * passages
        if says_more:
            assert kinds.count("relation") >= 10
            assert passages <= 8
        else:
            assert passages >= 10
        run(g.close())
