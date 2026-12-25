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

## Kuzu files opened through a symlink

Kuzu used to name its log after the symlink. A process that crashed on 0.4.0 or earlier
with the database open through a symlink to the file left its last writes in
`<link>.wal`, which later releases do not read. If that file exists, open and close
the link once with the old release before you upgrade, and before anything opens the
real path. Symlinks to a folder are not affected.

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
- The Ossie export renames two keys. Before: `doc["ontology"][0]["concept"]`. After:
  `doc["concepts"][0]["name"]`. Export again to replace saved documents.
- A certification in `insert_facts` whose `until` is in the future or before its `at` fails
  with `invalid_argument`. Before: the relation was stored as not certified. After: fix or
  drop that `until` first, also in an old export.
- TypeScript store constructors refuse unknown options. Before:
  `new SQLiteStore(path, { readonly: true })` opened a writable store. After: it throws
  `unknown_key`, so write `read_only: true`.
- An MCP token must be ASCII. Before: the server started with a token such as `töken`.
  After: it stops with `invalid_setting`, so make one with `openssl rand -hex 32`.
- With a schema that gives `Manager` the parent `Person`, a type filter now includes
  subtypes. Before: `entities.list(type="Person")` left managers out. After: it returns
  them too, so check `entity.type == "Person"` where you want only that type.
- `check_answerable` also looks for a term in string property values
  ([what covers a term](trust.md#what-covers-a-term)). Before: a term stored only
  in a value was in `missing`, and the verdict was `partial` or `not_answerable`. After: its
  status is `value`, and the verdict can be `answerable` or `uncertain`. To treat it as before,
  look for the status `value` in `terms`.

## Changed ids

Ids now spell a word-leading dot as `dot`, so `.NET` and `NET` are two entities,
spell a minus sign before a number, `%`, and `!` as `minus`, `percent`, and
`bang`, so `-5` and `5` are two entities, and entity names fold with NFKC and
casefold. An entity whose name has a leading dot, one of those symbols, or
characters that NFKC folds, gets a new id the next time a source names it. Find
the old and new entity with `maintenance.duplicate_entities` and fold them with
`entities.merge`.
