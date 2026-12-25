from helpers import run

from selfgraph import SelfGraph, SQLiteStore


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
