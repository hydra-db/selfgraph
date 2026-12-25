import pytest
from helpers import fresh_graph, run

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
