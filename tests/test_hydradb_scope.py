import os
import sqlite3

import pytest

from selfgraph import HydraDBStore, ValidationError
from selfgraph.cli import main
from selfgraph.runtime import GraphSettings, check_settings

BAD_ID = "must be a nonempty string with no control characters or lone surrogates"


def test_tenant_scopes_the_database_name_as_hydradb_spells_it():
    assert HydraDBStore("bolt://127.0.0.1:1", tenant="tenant-a")._database == "default.scope1.dGVuYW50LWE._"
    scoped = HydraDBStore("bolt://127.0.0.1:1", database="hydradb", tenant="acme", sub_tenant="team-1")
    assert scoped._database == "hydradb.scope1.YWNtZQ.dGVhbS0x"
    assert HydraDBStore("bolt://127.0.0.1:1", tenant="acme", sub_tenant="")._database == "default.scope1.YWNtZQ._"
    assert HydraDBStore("bolt://127.0.0.1:1", database="work")._database == "work"


@pytest.mark.parametrize(
    ("options", "field", "message"),
    [
        ({"tenant": ""}, "tenant", f"HydraDB tenant {BAD_ID}"),
        ({"tenant": "a\x85b"}, "tenant", f"HydraDB tenant {BAD_ID}"),
        (
            {"tenant": "a", "sub_tenant": "b\nc"},
            "sub_tenant",
            f"HydraDB sub_tenant {BAD_ID}",
        ),
        ({"tenant": "a\ud800"}, "tenant", f"HydraDB tenant {BAD_ID}"),
        ({"tenant": "a", "sub_tenant": "\udfff"}, "sub_tenant", f"HydraDB sub_tenant {BAD_ID}"),
        ({"sub_tenant": "team-1"}, "sub_tenant", "HydraDB sub_tenant needs a tenant"),
        (
            {"tenant": "x" * 200},
            "tenant",
            "HydraDB scoped database name is 284 bytes, over the 255-byte limit; use a shorter tenant or sub_tenant",
        ),
    ],
)
def test_bad_tenant_is_refused_with_the_option_named(options, field, message):
    with pytest.raises(ValidationError) as err:
        HydraDBStore("bolt://127.0.0.1:1", **options)
    assert (err.value.code, err.value.field, str(err.value)) == ("invalid_setting", field, message)


def test_tenant_settings_reach_the_hydradb_store_and_are_ignored_elsewhere():
    from selfgraph.runtime import GraphSettings, _build_store, ignored_settings

    hydradb = GraphSettings(store="hydradb", uri="bolt://127.0.0.1:1", tenant="acme", sub_tenant="team-1")
    assert _build_store(hydradb)._database == "default.scope1.YWNtZQ.dGVhbS0x"
    assert ignored_settings(hydradb) == []
    for store in ("neo4j", "cypher", "memgraph", "falkordb", "postgres", "kuzu", "ladybug", "sqlite"):
        settings = GraphSettings(store=store, tenant="acme", sub_tenant="team-1")
        assert ignored_settings(settings)[-2:] == ["tenant", "sub_tenant"], store


@pytest.mark.parametrize(
    ("tenant", "sub_tenant", "field"),
    [("", None, "tenant"), (None, "team-1", "sub_tenant"), ("a\ud800", None, "tenant"), ("x" * 200, None, "tenant")],
)
def test_check_settings_refuses_a_bad_tenant_without_opening_a_store(monkeypatch, tenant, sub_tenant, field):
    def no_driver(*args, **kwargs):
        raise AssertionError("check_settings opened a driver")

    monkeypatch.setattr("selfgraph.stores.hydradb.bolt_driver", no_driver)
    for settings in (
        GraphSettings(store="hydradb", uri="bolt://127.0.0.1:1", tenant=tenant, sub_tenant=sub_tenant),
        GraphSettings(tenant=tenant, sub_tenant=sub_tenant),
    ):
        with pytest.raises(ValidationError) as err:
            check_settings(settings)
        assert (err.value.code, err.value.field) == ("invalid_setting", field)
    neo4j = GraphSettings(store="neo4j", uri="bolt://127.0.0.1:1", tenant=tenant, sub_tenant=sub_tenant)
    assert check_settings(neo4j).sub_tenant == sub_tenant


def test_default_migrate_copies_into_the_tenant_scope_later_commands_read(monkeypatch, tmp_path):
    seen = []

    class Recorder:
        def __init__(self, folder, **kwargs):
            seen.append(kwargs)
            raise RuntimeError("recorded")

    source = tmp_path / "graph.sqlite"
    with sqlite3.connect(source) as db:
        db.execute("create table t (x)")
    monkeypatch.setattr("selfgraph.stores._local.LocalHydraDBStore", Recorder)
    for key in ("SELFGRAPH_STORE", "SELFGRAPH_URI", "SELFGRAPH_DATABASE", "SELFGRAPH_TENANT", "SELFGRAPH_SUB_TENANT"):
        monkeypatch.delenv(key, raising=False)
    argv = ["--database", "work", "--tenant", "acme", "--sub-tenant", "team-1", "migrate", "--from", os.fspath(source)]
    assert main(argv) != 0
    assert [(k["database"], k["tenant"], k["sub_tenant"]) for k in seen] == [("work", "acme", "team-1")]


def test_distinct_tenants_never_share_a_scope():
    from selfgraph.stores.hydradb import tenant_database

    pairs = [("a", None), ("b", None), ("\ufffd", None), ("\u00e9", None), ("e\u0301", None), ("\U0001f600", None)]
    pairs += [("a.b", None), ("a", "b"), ("ab", None), ("a", "_"), ("a_", None)]
    names = [tenant_database(None, tenant, sub_tenant) for tenant, sub_tenant in pairs]
    assert len(set(names)) == len(pairs)
    for tenant in ("\ud800", "a\udfff"):
        with pytest.raises(ValidationError):
            tenant_database(None, tenant, None)
