import pytest
from helpers import KUZU, make_store, run

from selfgraph import CypherStore, HydraDBStore, KuzuStore, Neo4jStore, SelfGraph, SyncSelfGraph
from selfgraph.errors import HINTS, ValidationError
from selfgraph.ids import _has_control, _has_surrogate, _unstorable


@pytest.mark.parametrize("value", ["false", 0, 1])
@pytest.mark.parametrize(
    ("schema", "field"),
    [
        ({"entities": [{"name": "T", "certified": None}]}, "entities[0].certified"),
        (
            {"entities": [{"name": "T", "properties": [{"name": "p", "required": None}]}]},
            "entities[0].properties[0].required",
        ),
        (
            {"entities": [{"name": "T", "definitions": [{"name": "d", "expression": "x", "certified": None}]}]},
            "entities[0].definitions[0].certified",
        ),
        ({"relations": [{"type": "R", "certified": None}]}, "relations[0].certified"),
    ],
)
def test_376_schema_rejects_coerced_booleans(schema, field, value):
    import copy

    schema = copy.deepcopy(schema)
    target = schema["entities"][0] if "entities" in schema else schema["relations"][0]
    if "properties" in target:
        target = target["properties"][0]
    if "definitions" in target:
        target = target["definitions"][0]
    target[field.rsplit(".", 1)[1]] = value
    store = make_store()
    try:
        run(store.initialize())
        with pytest.raises(ValidationError) as exc:
            SelfGraph(store, schema=schema)
        assert (exc.value.code, exc.value.field, exc.value.hint) == (
            "invalid_argument",
            field,
            HINTS["invalid_argument"],
        )
        assert str(exc.value) == f"invalid schema: {field}: expected boolean"
    finally:
        run(store.close())


@pytest.mark.parametrize("offset", ["start_offset", "end_offset"])
@pytest.mark.parametrize("value", ["2", True, False])
def test_376_evidence_rejects_coerced_offsets(offset, value):
    with SyncSelfGraph(make_store()) as graph:
        field = f"relations[0].evidence[0].{offset}"
        with pytest.raises(ValidationError) as exc:
            graph.insert.facts(
                {
                    "entities": [{"type": "T", "name": "a"}, {"type": "T", "name": "b"}],
                    "relations": [
                        {
                            "from_entity": "t:a",
                            "type": "R",
                            "to_entity": "t:b",
                            "evidence": [{"source_id": "s", offset: value}],
                        }
                    ],
                }
            )
        assert (exc.value.code, exc.value.field, exc.value.hint) == (
            "invalid_argument",
            field,
            HINTS["invalid_argument"],
        )
        assert str(exc.value) == f"invalid facts: {field}: expected number"


@pytest.mark.parametrize(
    ("call", "key", "message"),
    [
        (
            lambda g: SelfGraph(g.store, namespce="x"),
            "namespce",
            "unknown option 'namespce' for SelfGraph; did you mean 'namespace'?",
        ),
        (
            lambda g: g.retrieve("x", stratgy="bfs"),
            "stratgy",
            "unknown option 'stratgy' for retrieve; did you mean 'strategy'?",
        ),
        (
            lambda g: g.insert.facts({}, sourse_id="s"),
            "sourse_id",
            "unknown option 'sourse_id' for insert.facts; did you mean 'source_id'? (valid options: source_id, event_time, schema, schema_mode, resolver, contradiction, placeholders)",
        ),
        (
            lambda g: g.entities.create("A", "T", evidence=[]),
            "evidence",
            "unknown option 'evidence' for entities.create (valid options: id, aliases, external_ids, properties)",
        ),
        (
            lambda g: g.entities.list(limt=5),
            "limt",
            "unknown option 'limt' for entities.list; did you mean 'limit'? (valid options: type, name, cursor, limit, placeholder)",
        ),
        (
            lambda g: g.maintenance.prune(apply=True),
            "apply",
            "unknown option 'apply' for maintenance.prune (valid options: min_relevance, older_than, types, relation_types, orphaned, retired_before, include_certified, dry_run)",
        ),
    ],
)
def test_399_unknown_options_are_coded(call, key, message):
    with SyncSelfGraph(make_store()) as graph:
        with pytest.raises(ValidationError) as exc:
            call(graph)
        assert (exc.value.code, exc.value.field, exc.value.hint) == ("unknown_key", key, HINTS["unknown_key"])
        assert str(exc.value) == message


@pytest.mark.skipif(not KUZU, reason="KuzuStore option validation is backend specific")
def test_399_unknown_store_option_is_coded():
    with pytest.raises(ValidationError) as exc:
        KuzuStore(":memory:", max_db_sise=1)
    assert (exc.value.code, exc.value.field, exc.value.hint) == ("unknown_key", "max_db_sise", HINTS["unknown_key"])
    assert str(exc.value) == (
        "unknown option 'max_db_sise' for KuzuStore; did you mean 'max_db_size'? "
        "(valid options: buffer_pool_size, max_db_size, compression, read_only)"
    )


@pytest.mark.parametrize("store_cls", [CypherStore, Neo4jStore, HydraDBStore])
def test_398_unknown_bolt_store_option_is_coded(store_cls):
    with pytest.raises(ValidationError) as exc:
        store_cls("bolt://h:1", max_connection_pool_sze=1)
    assert (exc.value.code, exc.value.field, exc.value.hint) == (
        "unknown_key",
        "max_connection_pool_sze",
        HINTS["unknown_key"],
    )
    assert str(exc.value) == (
        f"unknown option 'max_connection_pool_sze' for {store_cls.__name__}; did you mean 'max_connection_pool_size'?"
    )


@pytest.mark.parametrize(("value", "rendered"), [(10**400, "inf"), (-(10**400), "-inf"), (2.0, "2")])
def test_330_range_errors_render_numbers_like_typescript(value, rendered):
    with SyncSelfGraph(make_store()) as graph:
        a = graph.entities.create("a", "T")
        b = graph.entities.create("b", "T")
        with pytest.raises(ValidationError) as exc:
            graph.preferences.create(a.id, "k", b.id, strength=value)
        assert str(exc.value) == f"preference strength must be between 0 and 1, got {rendered}"


_CHAR_CASES = [
    ("", False, False, False),
    ("plain id", False, False, False),
    ("\x00", True, False, True),
    ("a\x00b", True, False, True),
    ("\t", True, False, False),
    ("line\nbreak", True, False, False),
    ("\x1f", True, False, False),
    ("\x20", False, False, False),
    ("\x7e", False, False, False),
    ("\x7f", True, False, False),
    ("\x85", True, False, False),
    ("\x9f", True, False, False),
    ("\xa0", False, False, False),
    ("\u2028\u2029", False, False, False),
    ("\u200b\ufeff", False, False, False),
    ("\ud7ff", False, False, False),
    ("\ud800", True, True, True),
    ("x\udbff", True, True, True),
    ("\udc00y", True, True, True),
    ("\udfff", True, True, True),
    ("\ue000", False, False, False),
    ("\ufffd\uffff", False, False, False),
    ("\U0001f600", False, False, False),
    ("\U0010ffff", False, False, False),
    ("caf\u00e9 \u65e5\u672c", False, False, False),
    ("ok" * 500 + "\x85", True, False, False),
]


@pytest.mark.parametrize(("text", "control", "surrogate", "unstorable"), _CHAR_CASES)
def test_866_character_checks_keep_their_verdicts(text, control, surrogate, unstorable):
    assert (_has_control(text), _has_surrogate(text), _unstorable(text)) == (control, surrogate, unstorable)


def test_866_character_checks_match_code_point_ranges():
    for cp in range(0x110000):
        ch = chr(cp)
        assert _has_control(ch) is (cp < 0x20 or 0x7F <= cp <= 0x9F or 0xD800 <= cp <= 0xDFFF), hex(cp)
        assert _has_surrogate(ch) is (0xD800 <= cp <= 0xDFFF), hex(cp)
        assert _unstorable(ch) is (cp == 0 or 0xD800 <= cp <= 0xDFFF), hex(cp)


@pytest.mark.parametrize("name", ["a\x85b", "a\ud800b", "a\x7f"])
def test_866_entity_names_with_control_characters_are_rejected(name):
    with SyncSelfGraph(make_store()) as graph:
        with pytest.raises(ValidationError) as exc:
            graph.entities.create(name, "T")
        assert str(exc.value) == "entity name cannot contain control or surrogate characters"


def test_run_cypher_accepts_a_whole_float_row_cap_like_typescript():
    from selfgraph._cypher_guard import check_run_limits

    check_run_limits(1, 1.0)
    check_run_limits(1, 10)
    for bad in (True, False, 0, 0.0, 1.5, float("inf"), float("nan"), 2**53):
        with pytest.raises(ValidationError):
            check_run_limits(1, bad)
