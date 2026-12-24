# Upgrading

What to change when you move from 0.3.0 to the next release. The
[changelog](../CHANGELOG.md) lists every change; this page covers the ones that
need action.

## The default store and migrate

0.3.0 kept every project's graph in one Kuzu file, `~/.selfgraph/default.kuzu`.
The default store is now a [local HydraDB node](backends.md#the-local-hydradb-node)
per project. A project whose Kuzu graph exists refuses to start an empty HydraDB
graph beside it and fails with code
[`store_migration_required`](errors.md#store_migration_required). Either copy the graph once:

```
selfgraph migrate
```

or keep using the Kuzu file by naming the store:

```python
from selfgraph import SelfGraph

graph = SelfGraph.connect(store="kuzu", uri="graph.kuzu")
```

```ts
import { SelfGraph } from "@hydradb/selfgraph";

const graph = SelfGraph.connect({ store: "kuzu", uri: "graph.kuzu" });
```

For the CLI and MCP server, pass `--store kuzu` or set `SELFGRAPH_STORE=kuzu`.
[Switching from Kuzu or SQLite](backends.md#switching-from-kuzu-or-sqlite) has the
details. Do not delete the Kuzu file before the migration finishes.

## MCP server

- The server serves the `core` tool profile by default. To serve every tool as 0.3.0 did:

  ```
  selfgraph mcp --tools all
  ```

  or set `"SELFGRAPH_TOOLS": "all"` in the entry's `env` ([tool profiles](mcp.md#tool-profiles)).
- Over HTTP every request needs `Authorization: Bearer <token>`. Set
  `SELFGRAPH_MCP_TOKEN` to a long random secret; a weak token fails at startup.
- `index_code` refuses remote git URLs unless the server runs with
  `--allow-remote-code` or `SELFGRAPH_ALLOW_REMOTE_CODE=1`.
- The `run_cypher` tool rejects `SHOW` statements. `run_cypher` in the Python and
  TypeScript API still runs them.
- Under the default `core` tool profile, an insert can fill the empty fields of a stored
  decision but not change its values. Before: `insert_facts` could set a decision to
  `reversed`. After: it keeps the stored status with a `stored_kept` warning, so start the
  server with `--tools write` to change decisions.

## CLI

- Flags are never abbreviated in the Python CLI. Before: `selfgraph --nam work search acme`.
  After: `selfgraph --namespace work search acme`.
- `export obsidian DIR` refuses a non-empty `DIR`. Add `--force` to write into it.
- `selfgraph sync` exits 1 when any source failed, so a script that ignored failures now stops.
- `selfgraph install` in a project no longer keeps the entry's `args` (including `--tools` and
  `--read-only`), `cwd`, `disabled`, `envFile`, or variables other than `SELFGRAPH_*`, and prints a
  warning for each one it drops. Before: `selfgraph install claude --tools write --read-only`, then
  `selfgraph install claude` kept `--tools write --read-only`. After: pass the flags on every run, or
  install with `--global`.
- `selfgraph llm enable` installs the LLM extra with an isolated installer: an empty working folder, no uv
  configuration files, and uv only from absolute `PATH` entries. Before: an index or credential set in your own
  `uv.toml` applied to that install. After: it does not, so set `UV_INDEX_URL` or install the extra yourself when
  the command fails with `missing_package`.

## Python and TypeScript API

- Python raises `ValidationError` with code `unknown_key` for an unknown option,
  where 0.3.0 raised `TypeError`. Catch `ValidationError`, or fix the option the
  message names.

  ```python
  from selfgraph import SelfGraph, ValidationError

  try:
      SelfGraph.connect(namespce="work")
  except ValidationError as error:
      assert error.code == "unknown_key"
  ```
- Reads without `as_of` or `known_at` leave out facts whose `event_time` is still
  to come ([scheduled facts](retrieval.md#scheduled-facts)). Pass `as_of` with that
  time to read them.
- A `provider=` reranker runs only where reranking would run `embeddings`, such as
  `level="max"` or `rerank="embeddings"`, not at the default level ([tiers](tiers.md#rules)).
- `export_facts` adds `exported_at`, and an insert of those facts no longer undoes later
  work. Before: inserting an old export put back its values. After: a record written or
  retired since the export stays as it is, with a `stored_kept` warning. Remove
  `exported_at` first to go back to the exported values, or to read the file with 0.4.0 or
  older.

## Changed ids

Ids now spell a word-leading dot as `dot`, so `.NET` and `NET` are two entities,
spell a minus sign before a number, `%`, and `!` as `minus`, `percent`, and
`bang`, so `-5` and `5` are two entities, and entity names fold with NFKC and
casefold. An entity whose name has a leading dot, one of those symbols, or
characters that NFKC folds, gets a new id the next time a source names it. Find
the old and new entity with `maintenance.duplicate_entities` and fold them with
`entities.merge`.
