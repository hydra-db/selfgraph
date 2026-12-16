# Changelog

Notable changes to both SDKs: the Python package `selfgraph` (tags `vX.Y.Z`) and
the TypeScript package `@hydradb/selfgraph` (tags `ts-vX.Y.Z`). An entry marked
**Python** or **TypeScript** applies to that SDK only; any other entry applies to
both. [Upgrading](docs/upgrading.md) says what to change in your code.

A pull request whose "Breaking changes" section is not `None.` adds its line
under Unreleased here.

## Unreleased

### Added

- `selfgraph migrate` copies a Kuzu or SQLite graph into the project's local HydraDB node, history included; `--to-store ladybug` copies into LadybugDB (#1188, #1197).
- Stores: `SQLiteStore` (#905, #914, #917), `LadybugStore` (#1197), and a local HydraDB node per project for `store="hydradb"` with no URI (#1187).
- `export_snapshot` and `import_snapshot`, with CLI commands (#901); `-` writes snapshots and facts to stdout (#1247).
- `drop_namespace` deletes a namespace, deletion records included (#946).
- `entities.retype` (#888), prune of retired history and orphaned entities (#898), and an opt-in maintenance schedule for the CLI and MCP server (#916).
- Event-time range filters on `relations.list`, `search`, `retrieve`, and `neighbors` (#1194); time arguments accept dates and year or month times (#1027).
- `run_cypher` takes a query timeout and a row cap (#878).
- MCP tool profiles: `--tools core|write|admin|all` (#882).
- Code index: impact from a git diff or commit range (#1195), the code graph as of a commit (#1196), commits and pull requests as sources (#1200), and imports for Java, Kotlin, PHP, and Rust (#1030).
- Retrieve: passages seeded lexically alongside entities (#889), entity aliases and properties in context (#890), conflicting current facts marked (#1192), and reversed decisions marked (#1080, #1171).
- Embedding seed vectors are stored in the graph and reused (#894).
- `diff` reports deletes, prunes, dedupes, and retired preferences (#879, #1177).
- Inserted text has secrets and private blocks redacted (#1193).
- `make dev`, `make test`, `make test-store`, and `make ci`, a store contract suite (`selfgraph.testing` and `@hydradb/selfgraph/testing`), and guides for adding a store or a code index language.

### Changed

- Derived entity IDs now spell `%`, `!`, and a signed minus before an ASCII digit; existing IDs are not migrated. Reinsert sources into a fresh namespace or rewrite stored IDs when needed (#1434).
- The HydraDB store requires HydraDB 0.6.0 and the local node runs 0.6.0. A 0.5.0 node is refused with `unsupported_store_version`; move a 0.5.0 graph with `export_snapshot` and `import_snapshot` (#1679).
- The default store is a local HydraDB node per project. A project with a Kuzu graph from 0.3.0 refuses to start an empty graph beside it until you run `selfgraph migrate` or set the store (#1189, #1209).
- Kuzu graphs are kept per project, and a locked graph opens read-only (#900).
- The MCP server serves the `core` tool profile by default (#882) and stays pinned to its namespace (#947).
- The MCP HTTP server always requires a bearer token and refuses weak ones (#868, #947, #1072).
- `index_code` refuses remote roots unless the server is started with `--allow-remote-code` (#871).
- CLI flags are never abbreviated (#1243). **Python**
- An unknown option raises `ValidationError` with code `unknown_key` instead of `TypeError` (#1204). **Python**
- The MCP `run_cypher` tool rejects `SHOW` statements; `run_cypher` in the Python and TypeScript API still runs them (#1040).
- `export obsidian` refuses a non-empty folder unless `--force` is given (#876).
- `selfgraph sync` exits 1 when a source failed (#1086) and skips gitignored files (#1042).
- Reads without `as_of` or `known_at` treat facts whose `event_time` is still to come as scheduled (#1096).
- Ids spell a word-leading dot as `dot`, so `.NET` and `NET` stay apart (#842), and entity names fold with NFKC and casefold (#902).
- The schema is stored per namespace and loaded by default (#884).
- Provider reranking stays off at the default level (#943).
- Node support matches the dependencies' engines (#822). **TypeScript**
- On the Cypher stores, Kuzu, and SQLite, an empty `checked_cypher` reads its note types from a store catalog, so a malformed stored document reachable only through those notes no longer raises `invalid_stored_data`; direct entity and relation reads still do (#1518).
- `SourceCountWitness` is a reserved label, so it cannot be used as an entity type (#1707).
- A stored field holding JSON (a name ending in `_json`) that is present but malformed raises `invalid_stored_data` naming that field, where it was decoded as empty or reported as another error (#1677).

### Deprecated

None.

### Removed

None.

### Fixed

- Supersede, `replace_source`, and source withdrawal keep exactly one current relation, preference, or decision (#887, #1020, #1024, #1082, #1219).
- Merge and unmerge keep the facts another merge or statement still backs, including chained merges (#1022, #1139, #1169, #1179, #1221).
- Sync re-extracts partly extracted sources, keeps going past a failing source, and keeps same-named files of different folders apart (#873, #877, #1094, #1211).
- Concurrent writers on FalkorDB, HydraDB, and Neo4j keep one current version per relation (#1015, #1049, #1183).
- `close()` waits for running writes (#1233).
- Code index fixes for stdlib imports, decorators, Express receivers, C# file-scoped namespaces, and Windows file URLs (#952, #1031, #1060).
- `retrieve` keeps context within `budget_tokens` in every format (#953).

### Security

- API keys and store passwords are masked in reprs, logs, errors, and printed settings (#949, #1051, #1155).
- Extraction input stays inside its prompt fence (#870).
- Obsidian export and code index file sources stay inside their root, and git hooks never write through symlinks (#1017, #1070).
- `selfgraph llm enable` installs from an empty folder, with uv configuration files off and uv taken only from absolute `PATH` entries, so a cloned repo's `pip/`, `uv` or `uv.toml` cannot steer the install (#1568). **Python**

## 0.3.0

See the GitHub release notes for `v0.3.0` and `ts-v0.3.0`.
