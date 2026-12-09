from collections.abc import Mapping
from contextlib import AbstractAsyncContextManager
from typing import Protocol, TypeVar, runtime_checkable

from .models import CypherResult, Extraction, JsonValue, ParsedDocument

__all__ = [
    "LLMClient",
    "Extractor",
    "Embedder",
    "Reranker",
    "GraphStore",
    "Provider",
    "EmbeddingVectors",
    "RerankScores",
]

EmbeddingVectors = list[list[float]]
RerankScores = list[float]

T = TypeVar("T")


@runtime_checkable
class LLMClient(Protocol):
    async def generate(self, *, system: str, user: str, output: type[T]) -> T:
        """Return structured output for one prompt.

        Extraction calls this once per pass for each chunk (entities, relations, preferences, decisions),
        each with a different output model, so the reply must match the model it is given; a mismatch raises
        ExtractionError naming the pass.

        See also the public EntitiesOut, RelationsOut, PreferencesOut, and DecisionsOut extraction models,
        SameEntity for entity resolution, and Verdict for contradiction judging.

        @param system (str): the system prompt.
        @param user (str): the user prompt.
        @param output (type[T]): the pydantic model the reply must validate against, such as one with a
            "relations" list.
        @return (T): an instance of output, or a mapping that validates against it.
        """
        ...


@runtime_checkable
class Extractor(Protocol):
    async def extract(self, document: ParsedDocument) -> Extraction: ...


@runtime_checkable
class Embedder(Protocol):
    async def embed(self, texts: list[str]) -> EmbeddingVectors:
        """Return one vector per text, in order, all of one length.

        @param texts (list[str]): the texts to embed.
        @return (list[list[float]]): the vectors.
        """
        ...


@runtime_checkable
class Reranker(Protocol):
    async def score(self, query: str, texts: list[str]) -> RerankScores:
        """Return one relevance score per context record text, in order, higher first.

        @param query (str): the retrieve query.
        @param texts (list[str]): the context records' texts.
        @return (list[float]): the scores.
        """
        ...


@runtime_checkable
class Provider(LLMClient, Embedder, Protocol):
    async def rerank(self, query: str, texts: list[str]) -> RerankScores:
        """Return one finite score per text in input order, with higher scores ranked first.

        @param query (str): the query.
        @param texts (list[str]): the candidate texts.
        @return (RerankScores): the scores.
        """
        ...


class _GraphTransaction(Protocol):
    async def run_cypher(
        self,
        query: str,
        params: Mapping[str, JsonValue] | None = None,
        *,
        timeout: float | None = None,
        max_rows: int | None = None,
    ) -> CypherResult:
        """Run a single Cypher statement and return its rows, stopping it at the timeout or row cap the store supports.

        @param query (str): the Cypher statement to run.
        @param params (Mapping[str, JsonValue] | None): query parameters.
        @param timeout (float | None): seconds the statement may run, or None for no limit.
        @param max_rows (int | None): most rows it may return, or None for no cap.
        @return (CypherResult): the resulting rows.
        """
        ...


@runtime_checkable
class GraphStore(_GraphTransaction, Protocol):
    async def initialize(self) -> None:
        """Create the ID constraints and any indexes the store needs."""
        ...

    def transaction(self) -> AbstractAsyncContextManager[_GraphTransaction]:
        """Group writes so an insert or relation update is all-or-nothing.

        @return (AbstractAsyncContextManager[_GraphTransaction]): a context manager
            whose ``run_cypher`` joins the transaction; it commits on clean exit
            and rolls back if the block raises.
        """
        ...
