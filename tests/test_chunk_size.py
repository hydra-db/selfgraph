import json

import pytest
from helpers import cli, extracting_llm, fresh_graph, run

from selfgraph import ValidationError
from selfgraph._ops import current_versions
from selfgraph.extraction.chunking import chunk_sizes
from selfgraph.ids import content_hash, source_version_id, text_version_id
from selfgraph.insert import _fingerprint

TEXT = " ".join(f"Ann met Bob in Paris on day {i}." for i in range(40))


def stored_chunks(g, sv):
    """Read a source version's stored chunk nodes in order.

    @param g (SelfGraph): the graph.
    @param sv (str): the source version id.
    @return (list[dict]): the chunk nodes.
    """
    return run(g.store.child_nodes(g.namespace, "SourceVersion", sv, "HAS_CHUNK", "Chunk", order_by="index"))


def current(g, source_id):
    """Read a source's current version ids.

    @param g (SelfGraph): the graph.
    @param source_id (str): the source id.
    @return (list[str]): the current version ids.
    """
    return run(current_versions(g.store, g.namespace, source_id))


def test_default_sizes_keep_the_version_id_and_fingerprint_of_before():
    assert text_version_id("doc", TEXT) == source_version_id("doc", content_hash(TEXT.encode("utf-8")))
    assert chunk_sizes() is None
    assert chunk_sizes(512) is None
    assert chunk_sizes(512, 64) is None
    assert chunk_sizes(chunk_overlap=64) is None
    assert chunk_sizes(100) == (100, 25)
    before = content_hash(json.dumps({"chunking": "tokens", "extraction": "regex"}, sort_keys=True).encode("utf-8"))
    assert _fingerprint(None, "regex", "tokens") == before
    assert _fingerprint(None, "regex", "tokens", (100, 25)) != before
    assert text_version_id("doc", TEXT, (100, 25)) != text_version_id("doc", TEXT, (100, 20))


def test_a_new_chunk_size_is_a_version_of_its_own_until_replace_source_retires_the_old():
    g = fresh_graph("chunk-size")
    default = run(g.insert.text(TEXT, source_id="doc")).source_version
    small = run(g.insert.text(TEXT, source_id="doc", chunk_size=16, chunk_overlap=4)).source_version
    assert small != default
    assert len(stored_chunks(g, small)) > len(stored_chunks(g, default))
    assert sorted(current(g, "doc")) == sorted([default, small])
    again = run(g.insert.text(TEXT, source_id="doc", chunk_size=16, chunk_overlap=4))
    assert (again.source_version, [w.code for w in again.warnings]) == (small, ["source_unchanged"])
    assert run(g.insert.text(TEXT, source_id="doc", chunk_size=512)).source_version == default
    replaced = run(g.insert.text(TEXT, source_id="doc", chunk_size=32, replace_source=True)).source_version
    assert current(g, "doc") == [replaced]


def test_the_llm_extractor_chunks_and_cites_at_the_given_size():
    llm = extracting_llm([("Person", "Ann"), ("City", "Paris")], [("Ann", "VISITED", "Paris")])
    g = fresh_graph("chunk-size-llm", llm=llm, extraction="llm")
    result = run(g.insert.text(TEXT, source_id="doc", chunk_size=64))
    stored = {c["id"] for c in stored_chunks(g, result.source_version)}
    assert sum(name == "_EntitiesOut" for name, _, _ in llm.calls) == len(stored) > 1
    cited = {e.chunk_id for e in run(g.relations.evidence(result.relations[0].id)).items}
    assert cited and cited <= stored


def test_sync_extracts_again_when_the_chunk_size_changes():
    g = fresh_graph("chunk-size-sync")
    first = run(g.insert.sync({"doc": TEXT}, chunk_size=16))
    assert [s.status for s in first.sources] == ["added"]
    assert [s.status for s in run(g.insert.sync({"doc": TEXT}, chunk_size=16)).sources] == ["unchanged"]
    moved = run(g.insert.sync({"doc": TEXT}))
    assert [s.status for s in moved.sources] == ["updated"]
    assert current(g, "doc") == [text_version_id("doc", TEXT)]


@pytest.mark.parametrize(
    ("options", "field", "message"),
    [
        ({"chunk_size": 0}, "chunk_size", "chunk_size must be at least 1, got 0"),
        (
            {"chunk_size": 8, "chunk_overlap": 8},
            "chunk_overlap",
            r"chunk_overlap \(8\) must be smaller than chunk_size",
        ),
        ({"chunk_overlap": -1}, "chunk_overlap", "chunk_overlap must be at least 0, got -1"),
        ({"chunk_size": "8"}, "chunk_size", "chunk_size must be an integer"),
    ],
)
def test_out_of_range_chunk_sizes_name_the_option(options, field, message):
    g = fresh_graph("chunk-size-bad")
    for call in (g.insert.text(TEXT, source_id="doc", **options), g.insert.sync({"doc": TEXT}, **options)):
        with pytest.raises(ValidationError, match=message) as raised:
            run(call)
        assert (raised.value.code, raised.value.field) == ("invalid_argument", field)


def test_cli_takes_chunk_size_and_chunk_overlap(capsys, tmp_path):
    g = fresh_graph("chunk-size-cli")
    out = cli(g, ["insert", "text", TEXT, "--source-id", "doc", "--chunk-size", "16", "--chunk-overlap", "4"], capsys)
    assert out["source_version"] == text_version_id("doc", TEXT, (16, 4))
    (tmp_path / "note.md").write_text(TEXT, encoding="utf-8")
    synced = cli(g, ["sync", str(tmp_path), "--chunk-size", "16"], capsys)
    assert len(stored_chunks(g, synced["sources"][0]["source_version"])) > 1
