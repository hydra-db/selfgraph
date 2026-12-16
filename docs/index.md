# SelfGraph

SelfGraph builds a knowledge graph from text. You read it back through typed
methods, graph traversal, or raw Cypher. It runs on any supported graph backend
and needs no vector store. The Python and TypeScript SDKs share one graph format.

1. [Concepts](concepts.md) introduces the graph, retrieval, time, and trust.
2. [Tutorial](tutorial/index.md) builds a first graph, then works through
   time-aware reads, superseding facts, and entity resolution.
3. [Reference](reference/index.md) covers APIs, configuration, and result formats.
   [Maintainer notes](maintainers/retrieval.md) cover retrieval internals.

Coming from 0.3.0? [Upgrading](upgrading.md) lists what to change, and the
[changelog](../CHANGELOG.md) lists every change.

Code snippets assume `graph`, an open `SelfGraph` from the [quickstart](quickstart.md) (`const graph = new SelfGraph(...)` in TypeScript), and an async context such as `python -m asyncio` or an ES module, so top-level `await` works. Every other name is imported or defined in the snippet or in an earlier one on the same page.
