from __future__ import annotations

import asyncio
import inspect
import threading
from collections.abc import Coroutine, Iterable, Iterator, Mapping
from datetime import date
from typing import TYPE_CHECKING, Any, Protocol, TypeVar, cast, overload

from typing_extensions import Unpack

from .client import SelfGraph, _ConnectionOptions, _GraphOptions, _RetrieveOptions
from .errors import CLOSED_MESSAGE, StoreError
from .models import CypherResult, Entity, EvidenceInput, JsonValue, Relation, RetrievalResult, _NoOptions
from .protocols import GraphStore
from .resources._common import DEFAULT_PAGE_LIMIT
from .schema import ContradictionMode, Schema

__all__ = ["SyncSelfGraph"]


_Result = TypeVar("_Result")


class _SyncProxy:
    def __init__(self, target: Any, run) -> None:
        self._target = target
        self._run = run

    def __getattr__(self, name: str) -> Any:
        attr = getattr(self._target, name)
        if not callable(attr):
            return attr

        def call(*args, **kwargs):
            result = attr(*args, **kwargs)
            if inspect.iscoroutine(result):
                return self._run(result)
            if inspect.isasyncgen(result):
                return self._drain(result)
            return result

        return call

    def _drain(self, agen):
        while True:
            try:
                yield self._run(agen.__anext__())
            except StopAsyncIteration:
                return


if TYPE_CHECKING:

    class _SyncResource(Protocol):
        def __getattr__(self, name: str) -> Any: ...

    class _SyncEntities(_SyncResource, Protocol):
        def create(
            self,
            name: str,
            type: str,
            *,
            id: str | None = None,
            aliases: list[str] | None = None,
            external_ids: dict[str, str] | None = None,
            properties: dict[str, JsonValue] | None = None,
        ) -> Entity:
            """Create an entity with an explicit id or derive one from its type and name."""
            ...

        def iterate(
            self,
            *,
            type: str | None = None,
            name: str | None = None,
            limit: int = DEFAULT_PAGE_LIMIT,
            placeholder: bool | None = None,
        ) -> Iterator[Entity]:
            """Yield entities across pages with optional type, name, and placeholder filters."""
            ...

    class _SyncRelations(_SyncResource, Protocol):
        def create(
            self,
            from_entity: str,
            type: str,
            to_entity: str,
            *,
            id: str | None = None,
            properties: Mapping[str, JsonValue] | None = None,
            event_time: date | str | None = None,
            evidence: Iterable[EvidenceInput] = (),
            contradiction: ContradictionMode | None = None,
            placeholders: bool = False,
        ) -> Relation:
            """Create a current relation between two entities."""
            ...

        def iterate(
            self,
            *,
            from_entity: str | None = None,
            type: str | None = None,
            to_entity: str | None = None,
            limit: int = DEFAULT_PAGE_LIMIT,
            include_invalidated: bool = False,
        ) -> Iterator[Relation]:
            """Yield relations across pages with optional relation and endpoint filters."""
            ...


class SyncSelfGraph:
    """Build and query a knowledge graph through synchronous methods."""

    def __init__(self, store: GraphStore, **kwargs: Unpack[_GraphOptions]) -> None:
        self._bind(SelfGraph(store, **kwargs))

    @classmethod
    def from_env(cls, **overrides: Unpack[_ConnectionOptions]) -> SyncSelfGraph:
        """Build a graph from SELFGRAPH_* environment variables.

        Args:
            **overrides: GraphSettings fields that take precedence over the environment.

        Returns:
            The constructed graph.
        """
        return cls._of(SelfGraph.from_env(**overrides))

    @classmethod
    def connect(cls, **settings: Unpack[_ConnectionOptions]) -> SyncSelfGraph:
        """Build a graph from store and LLM settings without importing a store class.

        Args:
            **settings: GraphSettings fields such as store, uri, auth, namespace, llm_provider, llm_model.

        Returns:
            The constructed graph.
        """
        return cls._of(SelfGraph.connect(**settings))

    @classmethod
    def _of(cls, graph: SelfGraph) -> SyncSelfGraph:
        obj = cls.__new__(cls)
        obj._bind(graph)
        return obj

    def _bind(self, graph: SelfGraph) -> None:
        self._loop = asyncio.new_event_loop()
        self._loop_lock = threading.RLock()
        self._async = graph
        self.store = graph.store
        self.namespace = graph.namespace
        self.entities = cast("_SyncEntities", _SyncProxy(graph.entities, self._run))
        self.relations = cast("_SyncRelations", _SyncProxy(graph.relations, self._run))
        self.preferences = _SyncProxy(graph.preferences, self._run)
        self.decisions = _SyncProxy(graph.decisions, self._run)
        self.maintenance = _SyncProxy(graph.maintenance, self._run)
        self.insert = _SyncProxy(graph.insert, self._run)
        self.content = self.insert
        self.code = _SyncProxy(graph.code, self._run)

    @property
    def schema(self) -> Schema | None:
        """The graph-level schema, read-only.

        @return (Schema | None): the schema, or None when none is set.
        """
        return self._async.schema

    def _run(self, coro: Coroutine[Any, Any, _Result]) -> _Result:
        """Run a graph operation to completion on the graph's private event loop."""
        with self._loop_lock:
            if self._loop.is_closed():
                coro.close()
                raise StoreError(CLOSED_MESSAGE, code="graph_closed")
            try:
                asyncio.get_running_loop()
            except RuntimeError:
                return self._loop.run_until_complete(coro)

            out: dict[str, Any] = {}

            def worker() -> None:
                try:
                    out["value"] = self._loop.run_until_complete(coro)
                except BaseException as exc:  # noqa: BLE001
                    out["error"] = exc

            thread = threading.Thread(target=worker)
            thread.start()
            thread.join()
            if "error" in out:
                raise out["error"]
            return cast(_Result, out["value"])

    def initialize(self) -> None:
        return self._run(self._async.initialize())

    def close(self) -> None:
        """Close the underlying store connection and the private event loop; safe to call twice.

        @return (None): nothing.
        """
        with self._loop_lock:
            if self._loop.is_closed():
                return
            try:
                self._run(self._async.close())
            finally:
                if not self._loop.is_closed():
                    self._loop.close()

    def run_cypher(
        self,
        query: str,
        params: Mapping[str, JsonValue] | None = None,
        *,
        timeout: float | None = None,
        max_rows: int | None = None,
        **options: Unpack[_NoOptions],
    ) -> CypherResult:
        """Run one raw Cypher statement directly against the store, within its timeout and row cap."""
        return self._run(self._async.run_cypher(query, params, timeout=timeout, max_rows=max_rows, **options))

    @overload
    def retrieve(
        self, query: str, *, entity_ids: None = None, **options: Unpack[_RetrieveOptions]
    ) -> RetrievalResult: ...

    @overload
    def retrieve(
        self, query: None = None, *, entity_ids: list[str], **options: Unpack[_RetrieveOptions]
    ) -> RetrievalResult: ...

    def retrieve(self, *args: Any, **kwargs: Any) -> RetrievalResult:
        """Retrieve budgeted context from a query or from starting entity ids."""
        return self._run(self._async.retrieve(*args, **kwargs))

    @property
    def tiers(self) -> dict[str, str]:
        """The level and the tier each capability runs at by default.

        @return (dict[str, str]): the level, the cap, and each capability's default tier.
        """
        return self._async.tiers

    def check_answerable(self, *args: Any, **kwargs: Any):
        return self._run(self._async.check_answerable(*args, **kwargs))

    def check_citations(self, *args: Any, **kwargs: Any):
        return self._run(self._async.check_citations(*args, **kwargs))

    def search(self, *args: Any, **kwargs: Any):
        return self._run(self._async.search(*args, **kwargs))

    def neighbors(self, *args: Any, **kwargs: Any):
        return self._run(self._async.neighbors(*args, **kwargs))

    def find_path(self, *args: Any, **kwargs: Any):
        return self._run(self._async.find_path(*args, **kwargs))

    def diff(self, *args: Any, **kwargs: Any):
        return self._run(self._async.diff(*args, **kwargs))

    def readiness(self):
        return self._run(self._async.readiness())

    def namespaces(self):
        return self._run(self._async.namespaces())

    def suggest_schema(self, **kwargs: Any):
        return self._run(self._async.suggest_schema(**kwargs))

    def export_obsidian(self):
        return self._run(self._async.export_obsidian())

    def export_facts(self):
        return self._run(self._async.export_facts())

    def export_snapshot(self):
        return self._run(self._async.export_snapshot())

    def import_snapshot(self, rows: list[dict[str, Any]], **options: Unpack[_NoOptions]):
        return self._run(self._async.import_snapshot(rows, **options))

    def drop_namespace(self):
        return self._run(self._async.drop_namespace())

    def __enter__(self) -> SyncSelfGraph:
        """Initialize the store and return the graph for use in a with block, closing it when that fails.

        @return (SyncSelfGraph): this graph.
        """
        try:
            self.initialize()
        except BaseException:
            self.close()
            raise
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()
