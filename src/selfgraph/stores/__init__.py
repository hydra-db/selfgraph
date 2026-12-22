from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .cypher import CypherStore, Neo4jStore
    from .falkordb import FalkorDBStore
    from .hydradb import HydraDBStore
    from .hydradb_cloud import HydraDBCloudStore
    from .kuzu import KuzuStore
    from .ladybug import LadybugStore
    from .sqlite import SQLiteStore

__all__ = ["CypherStore", "Neo4jStore", "FalkorDBStore", "HydraDBStore", "KuzuStore", "LadybugStore", "SQLiteStore"]
__all__ += ["HydraDBCloudStore"]

_LAZY = {
    "CypherStore": ("selfgraph.stores.cypher", "CypherStore"),
    "Neo4jStore": ("selfgraph.stores.cypher", "Neo4jStore"),
    "FalkorDBStore": ("selfgraph.stores.falkordb", "FalkorDBStore"),
    "HydraDBStore": ("selfgraph.stores.hydradb", "HydraDBStore"),
    "HydraDBCloudStore": ("selfgraph.stores.hydradb_cloud", "HydraDBCloudStore"),
    "KuzuStore": ("selfgraph.stores.kuzu", "KuzuStore"),
    "LadybugStore": ("selfgraph.stores.ladybug", "LadybugStore"),
    "SQLiteStore": ("selfgraph.stores.sqlite", "SQLiteStore"),
}


def __getattr__(name: str):
    if name in _LAZY:
        import importlib

        module_name, attr = _LAZY[name]
        return getattr(importlib.import_module(module_name), attr)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
