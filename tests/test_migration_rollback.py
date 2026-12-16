import asyncio

import pytest

from selfgraph import SelfGraph, ValidationError
from selfgraph._snapshot import ImportReceipt, migration_receipt, restore_rows, snapshot_rows
from selfgraph.runtime import _copy_graph
from selfgraph.stores.sqlite import SQLiteStore


@pytest.mark.parametrize("names", [("b",), ("a", "b")])
def test_migration_preserves_concurrent_writes(tmp_path, names):
    """Refuse an occupied target and undo only the import in any earlier namespace."""
    source = str(tmp_path / "source.sqlite")
    target = str(tmp_path / "target.sqlite")

    async def create(path, ns, name):
        async with SelfGraph(SQLiteStore(path), namespace=ns) as graph:
            await graph.entities.create(name, "Person")
            if ns == "a":
                await graph.entities.create("Owner", "Person")
                await graph.preferences.create("person:owner", "friend", "person:imported")

    async def run():
        for ns in names:
            await create(source, ns, "Imported")
        reader = SQLiteStore(source)
        original = reader.match_nodes

        async def during_export(ns, *args, **kwargs):
            if ns == "b":
                reader.match_nodes = original
                for name in names:
                    async with SelfGraph(SQLiteStore(target), namespace=name) as other:
                        before = [entity.name for entity in (await other.entities.list()).items]
                        assert sorted(before) == (["Imported", "Owner"] if name == "a" else [])
                        await other.entities.create("Independent", "Person")
                        if name == "a":
                            await other.preferences.create("person:owner", "friend", "person:independent")
            return await original(ns, *args, **kwargs)

        reader.match_nodes = during_export
        with pytest.raises(ValidationError, match="already holds data"):
            await _copy_graph(reader, SQLiteStore(target), target, "hint", shared=True)

        for ns in names:
            async with SelfGraph(SQLiteStore(target), namespace=ns) as graph:
                remaining = sorted(entity.name for entity in (await graph.entities.list()).items)
                assert remaining == (["Independent", "Owner"] if ns == "a" else ["Independent"])
                if ns == "a":
                    edges = [row for row in await graph.export_snapshot() if row.kind == "edge"]
                    owner = next(row for row in edges if row.type == "HAS_PROFILE")
                    assert owner.from_id == "person:owner"
                    assert any(row.from_id == owner.to_id and row.to_id == "person:independent" for row in edges)

    asyncio.run(run())


@pytest.mark.parametrize("partial", [True, False])
def test_rollback_matches_persisted_rows(partial):
    """Simulate a committed prefix or a destination omitting null relation properties."""

    async def run():
        store = SQLiteStore(":memory:")
        await store.initialize()
        receipt = ImportReceipt()
        rows = [
            {"kind": "node", "label": "Entity", "props": {"id": oid, "name": oid, "type": "Person"}}
            for oid in ("a", "b")
        ]
        rows.append(
            {
                "kind": "edge",
                "type": "KNOWS",
                "from_label": "Entity",
                "to_label": "Entity",
                "from_id": "a",
                "to_id": "b",
                "props": {"id": "r", "revision": 1, "note": None},
            }
        )
        upsert = store.upsert_nodes
        edges = store.create_edges

        async def prefix(ns, label, batch, **kwargs):
            await upsert(ns, label, batch[:1], **kwargs)
            raise RuntimeError("later chunk failed")

        async def omit_null(ns, left, right, batch):
            kind, src, dst, props = batch[0]
            await edges(ns, left, right, [(kind, src, dst, {k: v for k, v in props.items() if v is not None})])

        token = migration_receipt.set(receipt)
        try:
            if partial:
                store.upsert_nodes = prefix
                with pytest.raises(RuntimeError, match="later chunk"):
                    await restore_rows(store, "test", rows)
                store.upsert_nodes = upsert
            else:
                store.create_edges = omit_null
                await restore_rows(store, "test", rows)
            assert (await snapshot_rows(store, "test"))[-1].nodes == (1 if partial else 2)
            await receipt.undo(store, "test")
            assert (await snapshot_rows(store, "test"))[-1].nodes == 0
        finally:
            migration_receipt.reset(token)
            await store.close()

    asyncio.run(run())
