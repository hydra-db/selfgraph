import pytest
from helpers import run

from selfgraph import StoreError, ValidationError
from selfgraph.ids import canonical_entity_id
from selfgraph.stores.pg_hydradb import PgHydraDBStore, _id_key, _kind_type, _reloading, _row_key, _Table

URI = "postgresql://reader:secret@127.0.0.1:1/app"


def test_a_pool_size_below_one_is_refused_with_its_field():
    for size in (0, -1, 1.5, True, "4"):
        with pytest.raises(ValidationError, match="pool_size must be an integer >= 1") as caught:
            PgHydraDBStore(URI, graph="work", pool_size=size)
        assert caught.value.field == "pool_size"


def test_a_text_key_the_sdk_would_change_is_escaped_in_its_id_and_read_back():
    for key in ("ACME Corp", "acme corp", "100%", " pad ", "Chloé", "é", "a\tb", "日本"):
        text = _id_key(key)
        assert canonical_entity_id(f"company:{text}") == f"company:{text}"
        assert _row_key(text) == key
    assert [_id_key(k) for k in ("acme", "sku-12", "日本", "ACME Corp")] == [
        "acme",
        "sku-12",
        "日本",
        "%41%43%4d%45%20%43orp",
    ]
    assert [_row_key(t) for t in ("%61cme", "%zz", "%ff", "100%")] == [None, None, None, None]


def test_an_id_with_no_colon_names_no_row():
    store = PgHydraDBStore(URI, graph="work")
    company = _Table("company", "company", '"s"."companies"', "Company", '"slug"', "text")
    assert store._keys({"company": company}, ["company", "company:", "company:acme"]) == {"company": ["", "acme"]}


def test_a_kind_that_gives_no_type_or_a_reserved_one_gives_none():
    assert [_kind_type(k) for k in ("works at", "prefers", "has_profile", "---")] == ["WORKS_AT", None, None, None]


def test_a_missing_table_after_connect_says_the_graph_changed():
    store = PgHydraDBStore(URI, graph="work")
    gone = type("UndefinedTable", (Exception,), {"sqlstate": "42P01"})('relation "s.companies" does not exist')
    assert "pg_hydradb is not installed" in str(store._error(gone))
    store._ready = True
    changed = store._error(gone)
    assert changed.code == "graph_unavailable"
    assert str(changed) == (
        "pg_hydradb graph 'work' changed after the store read its registration "
        '(relation "s.companies" does not exist); reconnect the store'
    )
    assert store._changed
    run(store.close())


def test_a_retried_read_gets_its_iterator_inputs_again():
    calls = []

    async def read(store, ns, terms, *, any_of=None):
        got = (list(terms), list(any_of["id"]))
        calls.append(got)
        if len(calls) == 1:
            store._changed = True
            raise StoreError("relation does not exist")
        return got

    store = PgHydraDBStore(URI, graph="work")

    async def reload():
        store._changed = False

    store._reload = reload
    wrapped = _reloading(read)
    result = run(wrapped(store, "ns", iter(["acme"]), any_of={"id": iter(["company:acme"])}))
    assert result == (["acme"], ["company:acme"])
    assert calls == [(["acme"], ["company:acme"]), (["acme"], ["company:acme"])]


def test_a_read_that_fails_during_a_reload_joins_it_and_tries_again():
    calls = []

    async def read(store, ns):
        calls.append(ns)
        if len(calls) == 1:
            store._loading = True
            raise StoreError("relation does not exist")
        return "rows"

    store = PgHydraDBStore(URI, graph="work")

    async def reload():
        store._loading = False

    store._reload = reload
    assert run(_reloading(read)(store, "ns")) == "rows"
    assert calls == ["ns", "ns"]
