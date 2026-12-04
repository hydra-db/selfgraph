from __future__ import annotations

from typing import TYPE_CHECKING

from ._diagram import neighbors_dot, neighbors_mermaid
from .citations import check_citations
from .client import SelfGraph
from .errors import (
    ConflictError,
    ErrorCode,
    ExtractionError,
    NotFoundError,
    PromptTemplateError,
    SelfGraphError,
    StoreError,
    TransientError,
    ValidationError,
)
from .extraction import DEFAULT_PROMPTS, LLMExtractor, NERExtractor
from .ids import decision_id, entity_id, normalize_rel_type, preference_id, profile_id, relation_id
from .llm import build_embedder, build_llm_client
from .llm.tasks import EmbeddingTask, LLMTask, LLMTasks
from .models import (
    AnswerabilityReport,
    Certification,
    CertificationInput,
    CitationReport,
    CodeFile,
    CodeIndexResult,
    CodeLimits,
    CodeNotice,
    CodeSkip,
    ContextEvidence,
    CypherResult,
    DecayResult,
    DecisionStep,
    DecisionTrace,
    DecisionTraceInput,
    DedupeGroup,
    DedupeResult,
    DeleteResult,
    DuplicateEntityGroup,
    Entity,
    EntityInput,
    EntityMatch,
    Evidence,
    EvidenceInput,
    Extraction,
    ExtractionInstructions,
    ExtractionPrompts,
    GraphDiff,
    ImpactedEntity,
    ImpactResult,
    InsertResult,
    InsertWarning,
    LintIssue,
    LLMConfig,
    MergeRecord,
    MergeRewrite,
    MigrateAttributesResult,
    NamespaceInfo,
    Neighbor,
    NeighborsResult,
    Page,
    ParsedDocument,
    PathResult,
    PathStep,
    Preference,
    PreferenceInput,
    PromptTemplate,
    PruneResult,
    Readiness,
    Relation,
    RelationInput,
    RenameTypeResult,
    RetrievalResult,
    RetrievalSeed,
    SearchHit,
    SearchPassage,
    SearchResult,
    SourceDiff,
    SourceVersion,
    Subgraph,
    SyncedSource,
    SyncResult,
    TermCoverage,
    TimelineEvent,
    UnmergeResult,
    UnsupportedSentence,
)
from .protocols import Embedder, Extractor, GraphStore, LLMClient, Reranker
from .resolution import DefaultResolver, EntityResolver, LLMResolver, ResolutionDecision, ResolverMode
from .schema import Definition, EntityType, PropertySpec, RelationEndpoint, RelationType, Schema, TermMapping
from .sync import SyncSelfGraph
from .tiers import Level

__version__ = "0.2.2"

if TYPE_CHECKING:
    from .stores.cypher import CypherStore, Neo4jStore
    from .stores.falkordb import FalkorDBStore
    from .stores.hydradb import HydraDBStore
    from .stores.kuzu import KuzuStore

_LAZY = {
    "CypherStore": ("selfgraph.stores.cypher", "CypherStore"),
    "Neo4jStore": ("selfgraph.stores.cypher", "Neo4jStore"),
    "FalkorDBStore": ("selfgraph.stores.falkordb", "FalkorDBStore"),
    "HydraDBStore": ("selfgraph.stores.hydradb", "HydraDBStore"),
    "KuzuStore": ("selfgraph.stores.kuzu", "KuzuStore"),
}


def __getattr__(name: str):
    if name in _LAZY:
        import importlib

        module_name, attr = _LAZY[name]
        module = importlib.import_module(module_name)
        return getattr(module, attr)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def __dir__() -> list[str]:
    return sorted(__all__)


__all__ = [
    "GraphDiff",
    "SelfGraph",
    "SyncSelfGraph",
    "CypherStore",
    "Neo4jStore",
    "FalkorDBStore",
    "HydraDBStore",
    "KuzuStore",
    "GraphStore",
    "LLMClient",
    "Extractor",
    "Embedder",
    "Reranker",
    "Level",
    "Entity",
    "Certification",
    "Relation",
    "Preference",
    "DecisionStep",
    "DecisionTrace",
    "Evidence",
    "InsertResult",
    "InsertWarning",
    "Page",
    "DeleteResult",
    "DecayResult",
    "PruneResult",
    "DedupeGroup",
    "DedupeResult",
    "RenameTypeResult",
    "MigrateAttributesResult",
    "DuplicateEntityGroup",
    "CypherResult",
    "EntityInput",
    "EntityMatch",
    "EvidenceInput",
    "CertificationInput",
    "RelationInput",
    "PreferenceInput",
    "DecisionTraceInput",
    "Extraction",
    "Schema",
    "EntityType",
    "RelationType",
    "RelationEndpoint",
    "PropertySpec",
    "TermMapping",
    "Definition",
    "LLMConfig",
    "PromptTemplate",
    "ExtractionInstructions",
    "ExtractionPrompts",
    "ParsedDocument",
    "RetrievalResult",
    "RetrievalSeed",
    "SearchResult",
    "SearchHit",
    "SearchPassage",
    "Subgraph",
    "NeighborsResult",
    "Neighbor",
    "PathResult",
    "PathStep",
    "neighbors_mermaid",
    "neighbors_dot",
    "AnswerabilityReport",
    "TermCoverage",
    "ContextEvidence",
    "CitationReport",
    "UnsupportedSentence",
    "check_citations",
    "Readiness",
    "LintIssue",
    "NamespaceInfo",
    "SourceDiff",
    "SourceVersion",
    "SyncedSource",
    "SyncResult",
    "CodeLimits",
    "CodeFile",
    "CodeSkip",
    "CodeNotice",
    "CodeIndexResult",
    "ImpactResult",
    "ImpactedEntity",
    "TimelineEvent",
    "EntityResolver",
    "ResolutionDecision",
    "DefaultResolver",
    "LLMResolver",
    "ResolverMode",
    "MergeRecord",
    "MergeRewrite",
    "UnmergeResult",
    "LLMExtractor",
    "NERExtractor",
    "DEFAULT_PROMPTS",
    "build_embedder",
    "build_llm_client",
    "EmbeddingTask",
    "LLMTask",
    "LLMTasks",
    "entity_id",
    "relation_id",
    "preference_id",
    "decision_id",
    "profile_id",
    "normalize_rel_type",
    "SelfGraphError",
    "ErrorCode",
    "ValidationError",
    "NotFoundError",
    "ConflictError",
    "ExtractionError",
    "PromptTemplateError",
    "StoreError",
    "TransientError",
    "__version__",
]
