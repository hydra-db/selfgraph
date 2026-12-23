import asyncio
import os

import pytest

from selfgraph import KuzuStore, SelfGraph
from selfgraph.errors import StoreError

pytest.importorskip("kuzu")


@pytest.mark.parametrize(
    ("uri", "store"),
    [
        ("bolt://u:hunter2@h:1", "Neo4jStore"),
        ("neo4j://h:1", "Neo4jStore"),
        ("memgraph://h:1", "Neo4jStore"),
        ("redis://h:1", "FalkorDBStore"),
        ("falkor://h:1", "FalkorDBStore"),
        ("falkors://h:1", "FalkorDBStore"),
        ("hydradb://h:1", "HydraDBStore"),
        ("https://u:hunter2@h:1", "a server store"),
    ],
)
def test_a_server_uri_is_refused_and_names_the_store_for_its_scheme(uri, store):
    with pytest.raises(StoreError) as raised:
        KuzuStore(uri)
    assert raised.value.code == "invalid_setting"
    assert raised.value.field == "uri"
    assert store in str(raised.value)
    assert "hunter2" not in str(raised.value)


def test_a_path_whose_directory_cannot_be_created_is_a_store_error(tmp_path, capsys):
    from selfgraph.cli import main

    (tmp_path / "file").write_text("")
    path = str(tmp_path / "file" / "dir" / "g.kuzu")
    with pytest.raises(StoreError) as raised:
        KuzuStore(path)
    assert (raised.value.code, raised.value.field) == ("invalid_setting", "uri")
    parent = str(tmp_path / "file" / "dir")
    assert str(raised.value) == f"could not open Kuzu database {path!r}: cannot create directory {parent!r} (ENOTDIR)"
    assert main(["--store", "kuzu", "--uri", path, "readiness"]) == 2
    assert capsys.readouterr().err.startswith(f"error[invalid_setting]: {raised.value}\n")


@pytest.mark.skipif(not hasattr(os, "geteuid") or os.geteuid() == 0, reason="permissions do not bind root")
def test_a_path_the_os_denies_is_invalid_setting_and_a_read_only_open_still_reads(tmp_path, capsys):
    from selfgraph.cli import main

    async def names(**options: object) -> list[str]:
        async with SelfGraph(store=KuzuStore(str(locked / "seed.kuzu"), **options)) as g:
            if not options:
                await g.entities.create("Ann", "Person")
            return [e.name for e in (await g.entities.list()).items]

    locked = tmp_path / "ro"
    locked.mkdir()
    path = str(locked / "g.kuzu")
    asyncio.run(names())
    locked.chmod(0o555)
    try:
        with pytest.raises(StoreError) as raised:
            KuzuStore(path)
        assert (raised.value.code, raised.value.field) == ("invalid_setting", "uri")
        assert str(raised.value) == (
            f"could not open Kuzu database {path!r}: cannot open file {path!r} (EACCES); make the file and its "
            "directory writable by this process, pass a path it can write, or set read_only to read an existing "
            "database"
        )
        assert main(["--store", "kuzu", "--uri", path, "entity", "list"]) == 2
        assert capsys.readouterr().err.startswith(f"error[invalid_setting]: {raised.value}\n")
        assert asyncio.run(names(read_only=True)) == ["Ann"]
        with pytest.raises(StoreError) as raised:
            asyncio.run(names())
        wal = str(locked / "seed.kuzu.wal")
        assert (raised.value.code, str(raised.value).split(" (")[0]) == (
            "invalid_setting",
            f"Kuzu query failed: cannot open file {wal!r}",
        )
    finally:
        locked.chmod(0o755)


def test_a_read_only_filesystem_is_invalid_setting():
    from selfgraph.stores.kuzu import _kuzu_error

    error = _kuzu_error(
        RuntimeError("IO exception: Cannot open file /mnt/g.kuzu: Read-only file system"), "x", "/mnt/g.kuzu"
    )
    assert (error.code, error.field) == ("invalid_setting", "uri")
    assert str(error).startswith("x: cannot open file '/mnt/g.kuzu' (EROFS); ")


@pytest.mark.skipif(not hasattr(os, "geteuid") or os.geteuid() == 0, reason="permissions do not bind root")
def test_an_unreadable_file_in_a_query_on_a_writable_store_stays_query_failed(tmp_path):
    async def load() -> None:
        async with SelfGraph(store=KuzuStore(str(tmp_path / "g.kuzu"))) as g:
            await g.run_cypher(f"LOAD FROM '{csv}' RETURN *")

    csv = tmp_path / "s.csv"
    csv.write_text("a\n")
    csv.chmod(0o000)
    try:
        with pytest.raises(StoreError) as raised:
            asyncio.run(load())
    finally:
        csv.chmod(0o644)
    assert (raised.value.code, raised.value.field) == ("query_failed", None)
    assert "Permission denied" in str(raised.value)


@pytest.mark.skipif(not hasattr(os, "geteuid") or os.geteuid() == 0, reason="permissions do not bind root")
def test_an_unreadable_database_opened_read_only_says_to_make_it_readable(tmp_path):
    path = tmp_path / "g.kuzu"
    asyncio.run(KuzuStore(str(path)).close())
    path.chmod(0o000)
    try:
        with pytest.raises(StoreError) as raised:
            KuzuStore(str(path), read_only=True)
    finally:
        path.chmod(0o644)
    assert (raised.value.code, raised.value.field) == ("invalid_setting", "uri")
    assert str(raised.value) == (
        f"could not open Kuzu database {str(path)!r}: cannot open file {str(path)!r} (EACCES); make the file "
        "readable by this process"
    )
