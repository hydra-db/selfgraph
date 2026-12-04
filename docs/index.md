# SelfGraph

SelfGraph builds a knowledge graph from text. You read it back through typed
methods, graph traversal, or raw Cypher. It runs on any supported graph backend
and needs no vector store. The Python and TypeScript SDKs share one graph format.

The graph holds entities, relations between them, preferences a subject holds,
and decision traces. Every write is an idempotent upsert with a deterministic id.
Relations and preferences keep their version history.

## Learn SelfGraph

1. [Concepts](concepts.md) explains how SelfGraph stores changes and finds context.
2. [Quickstart](quickstart.md) builds and queries a first local graph.
3. [Tutorial](tutorial/README.md) walks through time-aware reads, superseding
   facts, and entity resolution with runnable examples.

## Reference

| Page | Covers |
|------|--------|
| [Install](install.md) | The package and its optional extras. |
| [Inserting](inserting.md) | Extracting from text, and writing ready facts. |
| [Tiers](tiers.md) | The `level` preset, what each level picks, and the cost cap. |
| [Schema](schema.md) | Optional types that guide extraction and check writes. |
| [Ontology](ontology.md) | Terms, synonyms, definitions, grounding a question, and drafts from table metadata. |
| [Entity resolution](resolution.md) | Merging duplicate entities on insert, and undoing a merge. |
| [Resources](resources.md) | Typed CRUD over entities, relations, preferences, and decisions. |
| [Code](code.md) | Indexing source code into files, declarations, imports, and call sites, and resolving which declaration a call reaches. |
| [Retrieval](retrieval.md) | `retrieve`, how it seeds and traverses, `neighbors` and `find_path`, raw Cypher, and Obsidian and facts export. |
| [Answering safely](trust.md) | Readiness, answerability, hubs, and certified facts, for agents. |
| [Maintenance](maintenance.md) | Relevance decay, pruning, and merging duplicate relations. |
| [Tracing](tracing.md) | OpenTelemetry spans for inserts, retrieval, code indexing, and LLM calls. |
| [Backends](backends.md) | The built-in stores and how to add your own. |
| [CLI](cli.md) | The `selfgraph` command. |
| [MCP](mcp.md) | The Model Context Protocol server. |
| [Errors](errors.md) | Exceptions, messages, and logging. |
| [TypeScript](typescript.md) | The npm package and how it differs from Python. |

Out of scope for the core: a vector store, GraphRAG, text-to-Cypher, document
parsing, and row-level database ingestion. Source code parsing is the optional
`code` extra ([Code](code.md)). Embeddings are an optional
[seeding tier](retrieval.md#seeding-tiers) you supply the embedder for.

## Maintainer reference

- [Retrieval implementation](retrieval-implementation.md) covers scoring, ordering, and cross-SDK parity.
