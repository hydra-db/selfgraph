# MCP

SelfGraph ships a Model Context Protocol server. It exposes the graph to an MCP
client such as Claude Desktop, Cursor, or Codex, through the same API as the
library.

| SDK | Needs |
|-----|-------|
| Python | `pip install "selfgraph[mcp]"`, or `"selfgraph[mcp,kuzu]"` for the default embedded Kuzu store |
| TypeScript | the `@modelcontextprotocol/sdk` peer package, and `kuzu` for the default embedded Kuzu store |

## Quick setup

`selfgraph install` writes the server entry into an agent's config for you:

```bash
selfgraph install                      # every agent with a config folder in this project
selfgraph install claude cursor        # just these agents
selfgraph --store kuzu --uri ./graph.kuzu install --global
```

| Agent | Project file | User file (`--global`) |
|-------|--------------|------------------------|
| `claude` (Claude Code) | `.mcp.json` | `~/.claude.json` |
| `cursor` | `.cursor/mcp.json` | `~/.cursor/mcp.json` |
| `vscode` (VS Code, Copilot) | `.vscode/mcp.json` | none |
| `gemini` (Gemini CLI) | `.gemini/settings.json` | `~/.gemini/settings.json` |
| `windsurf` | none | `~/.codeium/windsurf/mcp_config.json` |
| `codex` | `.codex/config.toml` | `~/.codex/config.toml` |

- With no agent named, it installs for each agent whose folder (`.claude/`,
  `.cursor/`, and so on) already exists in the project, or in your home folder
  with `--global`. An agent with one scope uses it, so `windsurf` always writes
  the user file, and `vscode --global` fails.
- For `claude`, it also copies the SelfGraph skill to
  the `.claude/skills/selfgraph/` directory, or under `~/.claude/` with `--global`.
- Connection flags you pass, such as `--store`, `--uri`, `--namespace`, and
  `--schema`, go into the entry's `env` as `SELFGRAPH_*` variables, as written.
  Variables set only in your shell are not copied.
- A credential (`--auth`, `--llm-api-key`, or a URI with a user or password) is
  never written to a project file, since those are often committed. Pass
  `--global` to write it to your user config instead.
- Other servers and keys in the file are kept, and running it again changes
  nothing. In the Codex TOML file only the `[mcp_servers.selfgraph]` table and
  its subtables are rewritten; comments and the rest of the file stay byte for
  byte. A file that does not parse is left alone, and the command fails before
  writing any file.
- `--dry-run` prints what would change. `--remove` deletes the `selfgraph` entry
  and the skill.

The Python command writes `selfgraph mcp`, or `python -m selfgraph mcp` with the
current interpreter when the `selfgraph` on your path belongs to another
install. When that Python does not have the package the entry's store needs,
such as `kuzu`, it prints a warning. The TypeScript command writes the `npx`
command below, and adds the package the store needs: `-p kuzu` for embedded
Kuzu (the default), `-p falkordb`, or `-p pg`. Restart or reload the agent
afterwards.

## Client config

The server runs over stdio by default, or [over HTTP](#over-http). The client
launches it from its config:

```json
{
  "mcpServers": {
    "selfgraph": {
      "command": "selfgraph",
      "args": ["mcp"],
      "env": {
        "SELFGRAPH_STORE": "neo4j",
        "SELFGRAPH_URI": "bolt://localhost:7687",
        "SELFGRAPH_AUTH": "neo4j:password",
        "SELFGRAPH_NAMESPACE": "default"
      }
    }
  }
}
```

For TypeScript, use `"command": "npx"` with
`"args": ["-y", "-p", "@hydradb/selfgraph", "-p", "@modelcontextprotocol/sdk", "-p", "kuzu", "selfgraph", "mcp"]`.
The `-p kuzu` package is for embedded Kuzu, the default store. For FalkorDB use
`-p falkordb`, and for Postgres use `-p pg`. Neo4j, Memgraph, and HydraDB need no
extra package. The first start downloads `kuzu`
(about 185 MB). If the client stops the server before the download completes,
start the server again.

**Set variables in `env`.** Stdio clients start the server without your shell
environment, so `SELFGRAPH_*` variables exported in a terminal do not reach it.
The `env` block also keeps secrets out of `args`.

**Flags work too.** The [CLI connection flags](cli.md#connection-flags) work in
`args` before `mcp`, as in `["--store", "kuzu", "--uri", "graph.kuzu", "mcp"]`.

**Default store.** With no store and no URI from either, the server uses embedded
Kuzu at `~/.selfgraph/default.kuzu`, not the backend your shell points at.

**Startup.** The server [validates every setting](cli.md#validation) before it
serves, as the CLI does. The backend need not be reachable until the first tool
runs. A Kuzu file needs nothing running.

The server reports the installed SelfGraph version in its server info. The Python
server logs only warnings and errors from the MCP SDK on stderr.

**Schema and extraction.** `--schema` checks every insert tool against a
[schema](schema.md#cli-and-mcp). The `get_schema` tool returns it
(`format: "neo4j"` for a Neo4j graph schema), so an agent can read the expected
types before it writes. `--instructions` and `--prompts` steer `insert_text`
extraction.

## Over HTTP

`selfgraph mcp --transport http` serves the same tools over the streamable HTTP
transport each MCP SDK ships, at `http://HOST:PORT/mcp`, for clients that connect
to a URL instead of launching a command.

```bash
export SELFGRAPH_MCP_TOKEN=a-long-random-secret
selfgraph --store kuzu --uri graph.kuzu mcp --transport http --port 8765
```

| Flag | Meaning |
|------|---------|
| `--transport` | `stdio` (default) or `http`. |
| `--host` | Address to bind, default `127.0.0.1`. |
| `--port` | Port, default `8765`, from 1 to 65535. |
| `--token` | Bearer token every request must send. Default `SELFGRAPH_MCP_TOKEN`. |

The command serves until it gets SIGINT or SIGTERM, then closes the graph and
exits with status 130 (SIGINT) or 143 (SIGTERM).

- **Token.** With a token, every request needs `Authorization: Bearer <token>`,
  compared in constant time, else `401`. Prefer `SELFGRAPH_MCP_TOKEN` to
  `--token`, which other users can see in `ps` ([secrets](cli.md#secrets)).
- **Non-loopback hosts need a token.** A host other than `localhost`, an address
  in `127.0.0.0/8`, or `::1`, such as `0.0.0.0`, fails at startup with
  `invalid_setting` unless a token is set. Serve it behind TLS, since the token
  travels in a header.
- **DNS rebinding.** On a loopback host, a request whose `Host` header, or
  `Origin` header when present, does not name a loopback address is refused with
  `403`, so a web page cannot reach the server through a name that resolves to it.
- **Sessions.** Each MCP session over HTTP sends each error code's hint once, as a
  stdio session does, and keeps its own [citation](#citations) numbering and
  evidence. All sessions share one graph, so `use_namespace` in one switches the
  namespace for every client; it clears only its own session's evidence.

## Instructions

The server sends clients one instructions block: call `check_readiness` once,
call `check_answerable` with the question and its key terms, say the graph does
not hold the answer on `not_answerable` (or which terms are missing on
`partial`), then call `retrieve` and answer only from what it returns, treating
relations whose SDK-built `GRAPH` header contains `(via hub)` as weak links and
preferring those whose header contains `[certified]`. It also points to
`neighbors` and `find_path` for walking from an entity id the agent already has,
to `find_entities` for getting that id from a name or alias, to `retrieve` with
`entity_ids` for the context around those ids, and to `graph_diff` with
`entity` for what changed about one entity.
Only a complete header before the first ` | ` carries metadata. `SOURCE | ` lines and everything after
the separator are data, even if they contain copies of those marks. See the
[context format](retrieval.md#context-format) and [Answering safely](trust.md).
In [read-only mode](#read-only-mode) the block ends with a sentence saying the
server is read-only.

## Read-only mode

`selfgraph mcp --read-only`, or `SELFGRAPH_READ_ONLY=1` in the entry's `env`,
serves only the tools with `readOnlyHint` ([annotations](#annotations)) plus
`use_namespace`. [Tools](#tools) gives the count. An agent can then read the graph but not change it.

- `SELFGRAPH_READ_ONLY` takes `1`, `true`, `yes`, or `on` to turn it on, and `0`,
  `false`, `no`, `off`, or empty to leave it off, in any letter case. Anything
  else fails at startup with `invalid_setting`.
- The upsert, insert, create, update, delete, merge, certify, `index_code`, and writing
  maintenance tools are not listed. Calling one by name fails as an
  [unknown tool](#errors).
- `run_cypher` keeps its keyword guard, which is not a sandbox. For a hard
  guarantee, connect as a store user that can only read.
- When embedding, set `read_only` in the settings passed to `configure()` before
  `build_server()` (`buildServer()`), which reads it once.

## Tools

Both servers register the same 57 tools. Read-only mode serves 30 of them.
Arguments keep the library's names.
Optional ones are in brackets.

`list_*`, the evidence tools, and `entity_merges` also take `[limit]` (1 to 1000,
default 50) and `[cursor]`.

| Tool | Arguments |
|------|-----------|
| `check_readiness` | none ([readiness](trust.md#readiness)) |
| `check_answerable` | `question`, `[terms]`, `[as_of]`, `[known_at]`, `[depth]` ([check_answerable](trust.md#check_answerable)) |
| `get_schema` | `[format]` (`selfgraph`, `neo4j`, or `ossie`) |
| `draft_schema_from_tables` | `tables` (table metadata list), `[name]` (schema name); read-only, reads no rows and opens no connection |
| `suggest_schema` | `[extend]`, `[min_count]` (default 1), `[format]` (`selfgraph` or `neo4j`) ([suggesting a schema](schema.md#suggesting-a-schema-from-the-graph)) |
| `list_namespaces` | none ([several graphs](#several-graphs)) |
| `use_namespace` | `namespace` ([several graphs](#several-graphs)) |
| `upsert_text`, `insert_text` | `text`, `[source_id]`, `[event_time]`, `[metadata]`, `[resolver]`, `[contradiction]`, `[schema]`, `[schema_mode]`, `[instructions]`, `[prompts]`, `[replace_source]`, `[chunking]` (`tokens` or `markdown`, see [markdown chunking](inserting.md#markdown)), `[facts]` (stored with the text instead of extracting, see [facts with their text](inserting.md#facts-with-their-text)), `[full_result]` (default false; [result size](#result-size)) |
| `upsert_facts`, `insert_facts` | `facts` (an object with `entities`, `relations`, `preferences`, `decisions`), `[source_id]`, `[event_time]`, `[resolver]`, `[contradiction]`, `[schema]`, `[schema_mode]`, `[placeholders]` ([placeholders](inserting.md#references-to-entities-not-yet-inserted)), `[full_result]` (default false; [result size](#result-size)) |
| `index_code` | `[paths]` (local directories inside the working directory or remote git URLs, default the directory itself), `[ref]` (remote branch, tag or commit), `[languages]`, `[remove_missing]` (default true) ([indexing code](#indexing-code)) |
| `sync_folder` | `directory` (inside the working directory), `[globs]` (default `**/*.md` and `**/*.txt`), `[remove_missing]` (default false), `[resolver]`, `[contradiction]`, `[chunking]` (`tokens` or `markdown`) ([syncing a folder](#syncing-a-folder)) |
| `code_impact` | `entity_id`, `[direction]` (`in`, the default, or `out`), `[types]` (default `CALLS` and `CONSTRUCTS`), `[max_depth]` (default none), `[limit]` (default 500), `[as_of]`, `[known_at]` ([impact](code.md#impact)) |
| `create_entity` | `name`, `type`, `[id]`, `[aliases]`, `[external_ids]`, `[properties]` |
| `update_entity` | `id`, `[name]`, `[type]`, `[aliases]`, `[external_ids]`, `[properties]`, `[remove_aliases]`, `[remove_properties]` |
| `list_entities` | `[type]`, `[name]`, `[placeholder]` (true for placeholders only, false for the rest) |
| `find_entities` | `[name]` or `[external_id]` (one `{system: id}` pair), `[type]`, `[fuzzy]`, `[limit]` (default 10) ([looking up entities](resolution.md#looking-up-entities)) |
| `get_entity`, `delete_entity`, `entity_evidence`, `entity_merges` | `id` |
| `merge_entities` | `survivor_id`, `absorbed_id` ([merging by hand](resolution.md#merging-stored-entities-by-hand)) |
| `unmerge_entity` | `merge_id` |
| `create_relation` | `from_entity`, `type`, `to_entity`, `[id]`, `[properties]`, `[event_time]`, `[contradiction]`, `[evidence]` |
| `update_relation` | `id`, `[set_properties]`, `[remove_properties]`, `[event_time]`, `[evidence]` |
| `list_relations` | `[from_entity]`, `[type]`, `[to_entity]`, `[include_invalidated]` |
| `get_relation`, `delete_relation`, `relation_evidence`, `uncertify_relation` | `id` |
| `certify_relation` | `id`, `by` |
| `relation_versions`, `preference_versions` | `id`, `[newest_first]` (default true) |
| `create_preference` | `subject_entity`, `key`, `value_entity`, `[stance]`, `[id]`, `[about_entity]`, `[strength]`, `[properties]`, `[event_time]` |
| `update_preference` | `id`, `[strength]`, `[properties]`, `[remove_properties]`, `[event_time]`, `[clear]` |
| `list_preferences` | `[subject_entity]`, `[key]`, `[stance]` |
| `get_preference`, `delete_preference` | `id` |
| `create_decision` | `title`, `[steps]` (default `[]`), `[id]`, `[actor_entity]`, `[summary]`, `[rationale]`, `[outcome_entity]`, `[alternative_entities]`, `[status]`, `[event_time]` |
| `update_decision` | `id`, `[title]`, `[steps]`, `[actor_entity]`, `[summary]`, `[rationale]`, `[outcome_entity]`, `[alternative_entities]`, `[status]`, `[event_time]`, `[clear]` |
| `list_decisions` | `[actor_entity]`, `[status]` |
| `get_decision`, `delete_decision` | `id` |
| `retrieve` | `[query]` or `[entity_ids]` (one of them; see [from entity ids](retrieval.md#from-entity-ids)), `[strategy]`, `[depth]`, `[k]`, `[max_nodes]`, `[budget_tokens]`, `[as_of]`, `[known_at]`, `[seeds]`, `[skip_hubs]`, `[numbered]` ([citations](#citations)), `[rerank]`, `[include_subgraph]` (default false; [result size](#result-size)) |
| `check_citations` | `answer` ([citations](#citations)) |
| `search` | `query`, `[types]`, `[kinds]` (`entity`, `passage`), `[k]` (default 20), `[seeds]`, `[rerank]`, `[as_of]`, `[known_at]` ([search](retrieval.md#search)) |
| `neighbors` | `entity_id`, `[depth]` (1 to 4, default 1), `[direction]` (`out`, `in`, or `both`), `[types]`, `[limit]` (default 100), `[as_of]`, `[known_at]` ([navigating](retrieval.md#navigating-the-graph)) |
| `find_path` | `from_id`, `to_id`, `[max_depth]` (1 to 4, default 4), `[direction]` (default `both`), `[types]`, `[as_of]`, `[known_at]` |
| `graph_diff` | `since`, `[until]`, `[entity]`, `[timeline]`, `[limit]` (default 50), `[cursor]` ([changes between known times](#changes-between-known-times)) |
| `run_cypher` | `query`, `[params]` |
| `maintenance_decay` | `[half_life_days]`, `[now]`, `[dry_run]` |
| `maintenance_prune` | `[min_relevance]`, `[older_than]`, `[types]`, `[relation_types]`, `[include_certified]`, `[dry_run]` |
| `maintenance_dedupe_relations` | `[dry_run]` |
| `maintenance_migrate_attributes` | `type`, `action` (`rename`, `drop`, or `default`), `[from_key]`, `[to_key]`, `[key]`, `[value]`, `[dry_run]` ([property migrations](maintenance.md#migrate_attributes)) |
| `maintenance_rename_type` | `old`, `new`, `[kind]` (`entity` or `relation`), `[dry_run]` ([renaming a type](maintenance.md#rename_type)) |
| `maintenance_duplicate_entities` | `[type]`, `[threshold]` (default 0.92), `[limit]` (default 100), `[max_comparisons]` (default 1,000,000; `null` for no bound; past it the call fails with `scan_too_large`) ([finding duplicates](maintenance.md#duplicate_entities)) |

### Result size

A tool result goes into the agent's context, so the tools that can return
the most data return a bounded result by default.

- `retrieve` returns `reason`, `query`, `strategy`, `seeds` as `{id, score}`,
  `context`, `tiers`, `hubs`, and `evidence` when `numbered` is true. Its size
  follows `budget_tokens`, plus about 25 tokens for each seed (set by `k`).
  `include_subgraph: true` returns the full SDK result: `subgraph` (every
  collected record), each seed's `entity`, and `context_records`. That result
  is bounded by `max_nodes`, not by `budget_tokens`, and can be tens of
  thousands of tokens on a graph of a few thousand entities.
- `graph_diff` returns one page of 50 changes by default, with `next_cursor`
  set while more follow. A null `limit` also gives a page of 50.
- `insert_facts`, `insert_text`, `upsert_facts`, and `upsert_text` return the
  first 50 items of each list: `entities`, `relations`, `preferences`,
  `decisions`, `merges`, and `source_diff`'s `kept`, `added`, and `retired`.
  `warnings` holds the first warning of each code, then the earliest others, up
  to 50. `counts` gives the full length of each list (`counts.source_diff` for
  `source_diff`), and `truncated` is true when a list was cut. Without this
  bound, a batch of about 2,000 entities gives a result over 2 MB, which is more
  than the 1 MiB that the MCP Python client accepts over HTTP. To read every
  written record, read the graph (for example `graph_diff`), or pass
  `full_result: true` to get the full SDK result without `counts` and
  `truncated`.

The SDK and the CLI still return the full result.

### Citations

`retrieve` with `numbered: true` numbers the context records and lists them in
`evidence` ([citing the context](retrieval.md#citing-the-context)). Within one
server session the numbers continue: a second numbered `retrieve` starts after the
last number the first returned, so every number names one record.
`check_citations` checks an answer against all the evidence numbered
`retrieve` calls returned in the session. Each client session, over stdio or
[HTTP](#over-http), keeps its own. `use_namespace` and `configure()` clear it.

### Annotations

| Annotation | Tools |
|------------|-------|
| `readOnlyHint` | `check_*`, `get_*`, `list_*`, `*_versions`, `entity_evidence`, `relation_evidence`, `entity_merges`, `find_entities`, `maintenance_duplicate_entities`, `draft_schema_from_tables`, `suggest_schema`, `retrieve`, `search`, `neighbors`, `find_path`, `code_impact`, `graph_diff`, `run_cypher` |
| `destructiveHint` | Set on every other tool. True on `delete_*`, `maintenance_prune`, `maintenance_dedupe_relations`, `maintenance_rename_type`, and `maintenance_migrate_attributes`. |
| `idempotentHint` | Set on every other tool. True on `delete_*`, `maintenance_prune`, `maintenance_dedupe_relations`, `maintenance_rename_type`, `maintenance_migrate_attributes`, `upsert_facts`, `insert_facts`, `index_code`, `sync_folder`, `certify_relation`, `uncertify_relation`, and `use_namespace`. |

### Argument rules

**Types.**

- Time arguments (`event_time`, `as_of`, `known_at`, `since`, `until`, `now`, `older_than`) are ISO 8601
  text or a [relative time](inserting.md#relative-times) such as `7d`, read as the
  [CLI time flags](cli.md#arguments) are.
- Boolean arguments (`dry_run`, `include_invalidated`, `newest_first`) accept only
  JSON `true` or `false`.
- Number arguments (`limit`, `depth`, `k`, `max_nodes`, `budget_tokens`,
  `strength`, `half_life_days`, `min_relevance`) accept only JSON numbers, not
  text or booleans. A whole number such as `2.0` passes where an integer is
  expected.
- `create_decision`'s `steps` must be a list when given; `null` is rejected.
- `status` accepts only `active`, `completed`, or `reversed`. `stance` accepts only
  `preference` or `disinterest`.
- A relation, preference, or decision id needs its `relation:`, `preference:`,
  or `decision:` prefix.

**Table metadata.** `draft_schema_from_tables` takes `tables`, a list of mappings
with `name`, optional `description`, and `columns`. Each column has `name` and
optional `type`, `nullable`, `description`, and `references` (a table name).
Optional `name` names the returned SelfGraph schema mapping. It uses
`Schema.from_tables` (`fromTables`), reads no rows, opens no connection, and
changes no namespace or store. Review the draft before using it.

**Per-call overrides.** These override the server's setting for one call, as in
the library:

- `resolver` overrides `--resolver` ([entity resolution](resolution.md)).
- `contradiction` overrides `--contradiction`
  ([contradictions](schema.md#contradictions)).
- `schema` and `schema_mode` override `--schema` and `--schema-mode`.
- `insert_text`'s `instructions` and `prompts` override the server's extraction
  settings.

**Evidence.** `evidence` on `create_relation` and `update_relation` is a list of
`{source_id, chunk_id?, quote?, start_offset?, end_offset?, confidence?}` records.
`update_relation` adds them to the existing evidence.

**Updates** follow the [library rules](resources.md#clearing-fields). An omitted
field keeps its value. In `update_decision`, an explicit `null` clears a field
and `[]` empties `steps` or `alternative_entities`. `update_relation` ignores an
absent `remove_properties` key.

**Reads.**

- A `get_*` tool returns `null` for a missing id, as text and as the structured
  `result`. `get_relation` on a [retired relation](resources.md#relations) fails
  instead.
- `get_entity`, `get_relation`, `get_preference`, `get_decision`, and `get_schema`
  always put the object in the structured `result`, found or not
  (`{"result": {...}}` or `{"result": null}`), in both SDKs. The text content is the
  bare object or `null`.
- `relation_versions` and `preference_versions` return the list as one JSON text
  content and as the structured `result`.

**Maintenance.** The maintenance tools write only with `dry_run: false`. A
dry-run plan has no `deleted` block. `maintenance_duplicate_entities` never
writes.

### `run_cypher`

`run_cypher` runs one read statement. It must begin with `MATCH`,
`OPTIONAL MATCH`, `WITH`, `UNWIND`, `RETURN`, `SHOW`, `EXPLAIN`, or `PROFILE`.

A keyword guard, not a sandbox, rejects:

- any write, schema, transaction, or admin clause, including `INSERT`;
- a write keyword used as a bare alias or variable name (backtick-quote it);
- any `\u` escape, since Neo4j decodes those before parsing (pass such text as a
  parameter).

It is not scoped to the namespace, so filter on the `ns` property. Every `$name`
the query references must be in `params`, else it fails with
`missing parameter $name`. Unused params are dropped. Results look as described
in [Raw Cypher](backends.md#raw-cypher). A query that returns no rows, or that
the backend rejects, comes with [notes](trust.md#cypher-notes) in `warnings` or
in the error.

## Several graphs

A namespace is a separate graph in one store. The server starts in the namespace
from `--namespace` or `SELFGRAPH_NAMESPACE`, and an agent can see and switch
graphs without a restart.

- `list_namespaces` returns `active`, the namespace the tools read and write, and
  `namespaces`: each namespace in the store that holds entities, sources, or
  decisions, in name order, with its `entities` and current `relations` counts.
  An empty namespace is not listed.
- `use_namespace` switches every other tool to `namespace` for the rest of the
  session, including after `close()` reopens the graph. `configure()` resets it.
  It returns `namespace`, `previous`, `entities`, `relations`, and `empty`.
- A namespace with nothing stored is allowed, which is how a new graph starts.
  The result then has `empty: true`.
- The name is checked as `--namespace` is: not empty, no control characters, and
  no leading or trailing whitespace.
- The switch reuses the open store connection, so it works on an embedded Kuzu
  file, which only one process can open at a time.
- The other tools take no `namespace` argument. Switch first, then call them.
  `run_cypher` still sees every namespace.

## Indexing code

`index_code` runs [`graph.code.index`](code.md) on directories inside the
server's working directory or [remote git URLs](code.md#remote-repositories). Start
the server in the project directory. `ref` selects a branch, tag or commit for
remote roots. Each URL is fetched at depth 1 into a fresh temporary checkout
and cleaned up after indexing, including failures. Local containment checks
remain in force for local paths; only URL roots fetch. Table mappings and exact
model access edges use the same [code conventions](code.md#table-mappings).

- File URLs and local repository URL forms are decoded, resolved and checked
  against the server's working directory before any clone or temporary checkout.
  Sources outside it, including symbolic links that escape it, fail with
  `invalid_argument` and `field="roots"`. The check applies to the original source;
  checking the temporary checkout cannot establish containment. HTTP, HTTPS, SSH
  and git network URLs remain exempt from local containment.
- `paths` are resolved against the working directory after following links. A
  path that leads outside it, such as `..` or an absolute path elsewhere, fails
  with `invalid_argument`.
- When the working directory is the home directory or the filesystem root, every
  call fails with `invalid_argument`, so a server started there cannot read a
  whole disk.
- Unchanged files cost no write ([incremental runs](code.md#incremental-runs)).
- It returns `roots`, `counts` by status, `changed` (each file that was added,
  updated, or removed, with its entity and relation counts), `skipped`,
  `notices`, `ignored`, and `warnings`, instead of every file.

`code_impact` then takes an id from the indexed graph, such as
`function:src/db.py:connect`, and lists every caller that reaches it, or with
`direction` `out` everything it calls ([impact](code.md#impact)).

## Syncing a folder

`sync_folder` runs the same sync as [`selfgraph sync DIR`](cli.md#sync), once,
on a directory inside the server's working directory. Its arguments are the
command's flags except `--watch`: `globs` for `--glob`, and `remove_missing`,
`resolver`, `contradiction`, and `chunking`.

- `directory` is checked like an `index_code` path: one that leads outside the
  working directory, or a server started in the home directory or the
  filesystem root, fails with `invalid_argument`. One that is not a directory
  fails with `invalid_argument` on the `directory` field.
- A linked file inside the folder is followed only when it leads inside the
  working directory. One that leads outside it is skipped with a
  [`source_skipped`](errors.md#source_skipped) warning and is never read.
- The file is opened once, checked through its descriptor, and read through that
  same descriptor. Linux uses `/proc/self/fd`, macOS uses `F_GETPATH`, and Windows
  uses `GetFinalPathNameByHandleW`. Windows short-name aliases are expanded
  before the allowed root is captured. A failed descriptor check skips the file.
- TypeScript sandboxed reads on macOS and Windows need the optional `koffi`
  package (`npm install koffi`). `selfgraph install` includes it in agent setup
  on those platforms. Python uses only its standard library.
- It returns the sync result the CLI prints: `sources`, each with its
  `status`, and `warnings`.
- `remove_missing` retires every other source in the namespace, so the tool is
  marked idempotent and not destructive, like `index_code`: nothing is deleted
  and syncing a file again adds it back.

## Embedding

The tools share one graph that opens on the first call. `close()` closes it so the
process can exit, and the next call reopens it.

| Python (`selfgraph.mcp.server`) | TypeScript (`@hydradb/selfgraph/mcp`) |
|---------------------------------|---------------------------------------|
| `await configure(settings=None)`: sets the backend from `GraphSettings`, or the environment, and closes any open graph; its `read_only` decides the tools the next `build_server()` registers | `await configure(settings?)` |
| `build_server()`: returns the server | `await buildServer()` |
| `run_stdio(settings=None)`: configures and serves over stdio | `await runStdio(settings?)` |
| `run_http(settings=None, *, host="127.0.0.1", port=8765, token=None)`: configures and serves [over HTTP](#over-http) until interrupted; `token=None` reads `SELFGRAPH_MCP_TOKEN` | `await runHttp(settings?, { host?, port?, token? })`: resolves once listening to `{ url, close() }` |
| `await close()` | `await close()` |
| `TOOLS`: the tool functions | `TOOLS`, plus `callTool(tool, args, hinted?)`, which runs one tool without a server and resolves to `{ result, isError }`; pass the same `hinted` set across calls to send each code's hint once, as a server session does |

## Errors

A failing tool returns an MCP error result with the error flag set. Its
structured content is the error with its [code](errors.md#codes) and the tool
that failed, and its text is the same object as JSON:

```json
{
  "error": "Entity 'person:ad' does not exist in namespace 'default'; did you mean 'person:ada'?",
  "error_type": "NotFoundError",
  "code": "not_found",
  "hint": "The object does not exist in the namespace the message names. Check the id and the namespace, and use the `did you mean` suggestion when there is one. Do not create a placeholder object just to make the call pass.",
  "retryable": false,
  "docs": "https://github.com/hydra-db/selfgraph/blob/v<version>/docs/errors.md#not_found",
  "agent_guide": "site-packages/selfgraph/errors.md#not_found",
  "tool": "update_entity"
}
```

An error about one argument or key also carries `field`, such as
`"field": "limit"`. The `hint`, `docs`, and `agent_guide` fields come with the
first error of each code in a session, and are left out after that, so a
repeated failure costs fewer tokens. Each client session, over stdio or
[HTTP](#over-http), has its own, and so does each server built with
`build_server()` (`buildServer()` in TypeScript), so two servers in one process
do not share it; `configure` changes the backend and keeps the session.

A result with warnings, such as an insert, carries `warning_hints`, the hint
of each [warning code](errors.md#warning-codes) the session has not seen yet.
Each warning in `warnings` keeps its code every time; only the hint is sent once.

An error that is not a SelfGraph error has `error_type` `InternalError` and no
code.

- Arguments that do not match a tool's schema fail as the result above, a
  `ValidationError` with code `invalid_argument` (`unknown_key` for an unknown
  argument), `field`, and one `path: message` line per problem
  (`invalid arguments: format: expected 'selfgraph', 'neo4j' or 'ossie'`). Python and TypeScript give the
  same text and `field` for the same bad argument: a count below its minimum reads
  `invalid arguments: budget_tokens: must be >= 1`, and a number in a message has no
  `.0` when it is whole (`min_relevance must be between 0 and 1, got 2`).
- An unknown argument names the closest one, and lists the tool's arguments when
  there are at most eight.
- An unknown tool name fails as the result above, a `ValidationError` with code
  `invalid_argument` (`unknown tool 'list_entitys'`).
- Hints and the `maintenance_prune` note name the server's flags, as in the CLI
  ([errors](errors.md#messages)).

## Changes between known times

`graph_diff(since, until=None, entity=None, timeline=False, limit=50, cursor=None)` is a read-only tool. Pass ISO 8601 timestamps or relative
times such as `7d` for the `(since, until]` known-time window. It returns the same lists as
`graph.diff`: created entities; added, revised, retired, certified, and
uncertified relations; added and revised preferences; created and updated
decisions; merges and unmerges; and added source versions. `until` defaults to
now. It scans stored records, not a full audit log. Deletes and entity edits are
not visible; `limitations` includes that note. `entity` keeps only the changes
that involve that entity id ([one entity](retrieval.md#one-entity)).
`timeline: true` returns `since`, `until`, `events`, `limitations` and
`next_cursor` instead of the lists, each event `{at, change, record}`, oldest
first ([timeline](retrieval.md#timeline)). Each call returns one page of up to
`limit` (default 50) changes in timeline order, with `next_cursor` set while more follow;
pass it back as `cursor`, with the same `since` and `entity`, for the next page;
a relative `since` such as `7d` is read from the cursor.
A cursor from another window or entity fails with `invalid_cursor`
([pages](retrieval.md#pages)).
See [diff semantics and limits](retrieval.md#changes-between-known-times).


`SELFGRAPH_LLM_API_KEY_ENV` names an environment variable containing the LLM key.
The MCP runtime resolves it at startup, so a committed server entry can reference a key
without storing its value. `selfgraph llm enable provider/model --api-key-env MY_KEY`
adds this reference while keeping the existing store and URI.

Usage reporting is separately opt-in and off by default. See [usage telemetry](telemetry.md)
for `--telemetry true`, `--telemetry-url`, environment settings and the exact payload.
