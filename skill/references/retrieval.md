## Retrieval

```python
result = await graph.retrieve(
    "who led the Acme acquisition", strategy="bfs", depth=3, k=20, max_nodes=200, budget_tokens=3000, as_of=None
)
result.context
result.seeds
result.subgraph
```

Holding entity ids already (from `entities.find`)? Pass `graph.retrieve(entity_ids=["service:auth"], depth=2)`
instead of a query (TypeScript: `graph.retrieve(null, { entity_ids: [...] })`): the ids are the seeds at score
1, canonicalized like `neighbors`, all kept whatever `k` is, and a missing one raises `NotFoundError`. Pass a
query or `entity_ids`, not both. CLI: `selfgraph retrieve --entity ID` (repeatable); MCP: `retrieve` with
`entity_ids`.

To cite, pass `numbered=True`: each context record gets `#n` in its header (`GRAPH #3 | ...`) and
`result.evidence` lists `{n, kind, id, text}`. Have the model cite `[n]`, then `await
graph.check_citations(answer, result)` returns `ok`, `unknown` numbers, `uncited` sentences, `unsupported`
cited sentences with the words their records lack, and `outdated` sentences supported only with `superseded` or
`reversed` records. `outdated` does not change `ok`: say those held in the past, or cite a current record. A fact
marked `[unsourced]` in its header has no evidence; say it is not yet supported. No LLM. CLI: `retrieve --numbered`,
`check-citations ANSWER_FILE --evidence FILE`; MCP: `retrieve` `numbered`.

`strategy` is `"bfs"`, `"dfs"`, or `"ppr"` (personalized PageRank). `depth` is hops from each seed, `k` the
max seeds, and `max_nodes` caps the subgraph; `budget_tokens` trims only `result.context`. MCP `retrieve` leaves out
`subgraph` unless `include_subgraph` is true, so its result follows `budget_tokens`. `as_of` (a
datetime, ISO 8601 text, or a relative time such as `7d`; no offset means UTC) reads the graph as it was at
that valid time (`event_time`, else write time). Seeding scores every entity in two id-ordered passes, so its
cost grows linearly with the graph. `rerank="lexical"` (or `"embeddings"` with an `embedder=`) reorders the
context records by relevance to the query before the budget cuts them; it is `off` by default. See
`docs/retrieval.md`.

`await graph.search("charge card", types=["Function"], kinds=["entity"], k=20)` ranks entities (by the seeding
tiers) and source passages (BM25 over chunk text) for a query with no walk and no context: `result.hits` lists
`{kind, id, score, matched, entity | passage}`, best first, then by id, and `rerank` rescores them. Matching
splits camelCase words, so `charge card` finds `chargeCard` and `charge_card`. Use it to get ids; use
`retrieve` for context to answer from. Decisions, preferences, and relations are not search hits, so a search with
no hits does not mean the graph holds nothing on the topic: `retrieve` returns them. CLI: `selfgraph search QUERY [--type T] [--kind entity|passage]`; MCP:
`search`.


## Navigating from a known entity

```python
near = await graph.neighbors("company:acme", depth=2)
impact = await graph.neighbors("service:auth", direction="in", types=["DEPENDS_ON"])
path = await graph.find_path("person:ann", "company:globex")
```

Use these instead of `retrieve` when you already hold an entity id (from `entities.find`, a `retrieve` seed,
or a previous result) and need its surroundings or a connection, not context for a question. `neighbors` takes
`depth` (1 to 4), `direction` (`"out"`: what it points at, `"in"`: what points at it, `"both"`), `types`, and
`limit`; the result has `start`, `neighbors` (`{entity, distance}`, ordered by distance then id), the
`relations` walked, and `truncated`. `find_path` takes `max_depth` (1 to 4), `direction` (default `"both"`,
since extracted relations point either way), and `types`; its `steps` are `{relation, direction, entity}`, and
ties go to the lowest ids. Both walk current relations, take `as_of` and `known_at` like `retrieve`, skip
deleted entities, and raise `NotFoundError` for a missing start or end. CLI: `selfgraph neighbors ID`,
`selfgraph path FROM TO`; MCP: `neighbors`, `find_path`.

To show a walk to a person, `neighbors_mermaid(result)` or `neighbors_dot(result)` (TypeScript
`neighborsMermaid`, `neighborsDot`) renders a neighbors or path result as a Mermaid or DOT diagram; CLI:
`--format mermaid|dot` on `neighbors` and `path`.
