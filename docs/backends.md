# Backends

Pass a store to `SelfGraph(store=...)`. All logic lives in the SDK, and a store
only implements a small set of graph primitives, so the same graph runs on any
backend.

```python
from selfgraph import CypherStore, FalkorDBStore, HydraDBStore, KuzuStore, Neo4jStore

Neo4jStore("bolt://localhost:7687", auth=("neo4j", "password"))
CypherStore("bolt://localhost:7687", auth=("user", "password"))
FalkorDBStore(host="localhost", port=6379)
KuzuStore("graph.kuzu")
HydraDBStore("bolt://127.0.0.1:7687", auth=("neo4j", "<token>"))
```

| Store | Target | Extra |
|-------|--------|-------|
| `Neo4jStore` | Neo4j over Bolt. The same store as `CypherStore`. | core |
| `CypherStore` | Any Bolt and openCypher database, Memgraph included. Creates the id uniqueness constraints on `initialize()`. | core |
| `FalkorDBStore` | FalkorDB over its Redis protocol. | `falkordb` |
| `KuzuStore` | Embedded Kuzu, in process, no server. | `kuzu` |
| `HydraDBStore` | HydraDB 0.5.0 or newer. | core |
| `PgHydraDBStore` | Postgres tables that a pg_hydradb graph registers, read-only ([details](#postgres-tables-read-only)). | `postgres` |

Neo4j and Memgraph are tested on Bolt.

`SelfGraph.close()`, or leaving `async with`, closes the store you passed in.
Build a new store for each `SelfGraph` ([errors](errors.md#messages)). In
TypeScript, an unclosed graph on a server store keeps the Node process alive
([differences](typescript.md#differences)).

## Store options

**Bolt stores** take `auth` as any of:

- `"user:password"`;
- a bare token (user `neo4j`);
- a `(user, password)` pair;
- a driver auth object.

Any other shape raises `ValidationError` when the store is built.
`connection_timeout` and `connection_acquisition_timeout` default to 10 seconds
(`connectionTimeout` and `connectionAcquisitionTimeout` in TypeScript). Pass your
own driver settings to change them.

**`HydraDBStore`** takes its token bare or in the second slot of a pair.
See [Run HydraDB locally](quickstart.md#run-hydradb-locally) for the address
and token setup. On initialization, a server that reports a HydraDB version
below 0.5.0 raises [`unsupported_store_version`](errors.md#unsupported_store_version).
If the server does not report a recognizable HydraDB version, the connection
probe still runs.

Each node or edge row goes in one Bolt message, which HydraDB caps at 2 MiB, so a row
may take at most 2 MiB minus 64 KiB. A larger row raises `StoreError` before
it is written. Batches are split to stay under the cap.

For HydraDB 0.5.0, setting `GRAPH_WAL_FLUSH_INTERVAL_MS=1` in the server's
container environment reduces the wait for a durable write. The default is
10 ms and the minimum is 1 ms. The server still waits for its WAL flush before
acknowledging writes. More frequent flushes can increase object-storage requests.
Batch operations share this cost across records.

**`FalkorDBStore`** passes extra keyword arguments to the FalkorDB client and
rejects unknown ones. The TypeScript store accepts a
[fixed option set](typescript.md#differences). It omits `readonly`, a
cluster-only option that a standalone server rejects.

**`KuzuStore`** needs no server.

- It expands a leading `~` and creates the file's folder if needed.
- With no path, it opens `selfgraph_kuzu` in the current directory.
- An empty path or `:memory:` opens a separate in-memory database for each store.
  Stores opened on the same file path share that file's database instead.
  A store that passes different database options (such as `max_db_size` or
  `buffer_pool_size`) than the database already open on that path raises
  `ValidationError`; omitted options join the open database.
- For a file-backed database with an explicit `buffer_pool_size`, SelfGraph
  lowers Kuzu's automatic write-ahead log checkpoint threshold to at most
  one 512th of the pool. This frees committed write buffers sooner during
  repeated updates without dropping historical versions. In-memory databases
  cannot reclaim those buffers through disk checkpoints. The Python store
  honors an explicit `checkpoint_threshold` or `auto_checkpoint` override.
- Each open Kuzu database reserves 8 TB of virtual memory by default, so a
  process holding many can run out of address space. Pass `max_db_size` (a
  positive integer of bytes), as in `KuzuStore("graph.kuzu", max_db_size=1 << 30)`,
  or close each graph when done.
- Kuzu allows one process per database. While an MCP server or script holds the
  file, another process fails with a lock error. Route access through one
  long-lived process, or use a server backend.

## From settings

`SelfGraph.connect(...)` and `SelfGraph.from_env()` build the store and LLM
config from settings. They take the same settings as the
[CLI](cli.md#connection-flags). `from_env` reads `SELFGRAPH_STORE`,
`SELFGRAPH_URI`, `SELFGRAPH_AUTH`, `SELFGRAPH_DATABASE`, `SELFGRAPH_NAMESPACE`,
and the other `SELFGRAPH_*` variables. Every setting is validated when the graph
is built.

```python
SelfGraph.connect(store="hydradb", uri="bolt://127.0.0.1:7687", auth="neo4j:<token>")
SelfGraph.connect(store="kuzu", uri="graph.kuzu")
SelfGraph.connect(store="neo4j", uri="bolt://localhost:7687", auth="neo4j:password")
```

| Setting | Rules |
|---------|-------|
| `store` | `hydradb`, `neo4j`, `cypher`, `memgraph` (uses `CypherStore`), `falkordb`, `postgres` (uses `PgHydraDBStore`), or `kuzu`. Unset: embedded Kuzu at `~/.selfgraph/default.kuzu` when there is no URI (needs the `kuzu` extra), and HydraDB when there is one. |
| `uri` | Kuzu: the file path. A path-like URI such as `graph.kuzu` without `store="kuzu"` fails with a hint to pass it. FalkorDB: see below. An empty URI is a `ValidationError`. |
| `auth` | FalkorDB: `user:password`, or a bare password for the default user. FalkorDB takes no tokens. It wins over credentials in the URI. |
| `database` | FalkorDB: the graph name, default `selfgraph` (the `graph=` argument of `FalkorDBStore`). The graph is created on first use. Postgres: the pg_hydradb graph name, required. |
| `namespace` | Unset means `default`. An empty or blank one is a `ValidationError`, as for `SelfGraph(namespace="")`. |

A FalkorDB `uri` is `host:port`, or a `redis://`, `rediss://`, `falkor://`, or
`falkors://` URL such as `redis://user:password@host:port`. `rediss://` and
`falkors://` connect over TLS. Any other scheme, such as `bolt://`, is a
`ValidationError`. The URL's user and password are percent-decoded, so write a
literal `%` as `%25`; `auth` takes precedence over them.

## Concurrency

Inserts are idempotent upserts. Re-running one never duplicates data and
reconciles a partial earlier write. A multi-item insert validates every reference
before writing anything.

| | Transactional (Neo4j, Memgraph) | Auto-commit (HydraDB, Kuzu, FalkorDB) |
|---|---|---|
| A failed batch | Rolls back as one unit. | Can leave some of its writes in place. HydraDB runs writes that do not depend on each other concurrently, so they need not be the earlier ones. An update cut off between retiring a relation's or preference's current version and writing the next leaves no current version, and the next update or insert of it completes the write. One that finds a write of it still running in the same process, in a task that shares its outer transaction, raises `TransientError` instead. A decision update leaves the steps alone when they are unchanged, and writes new steps before it deletes stale ones, so a cut off update never loses a step. |
| Writers in one process | Serialized per subject node. | One write at a time per graph object. |
| Writers in separate processes | Each keeps its own version. A loser under heavy contention raises `TransientError` to retry. | Not serialized. Concurrent creates of one id can all report success with one write kept, and concurrent updates collapse to last-writer-wins, as when one completes an update another process is still writing. |

Within one process, one concurrent `create` of an id wins and the rest raise
`ConflictError`. Every backend keeps exactly one current version per relation or
preference. For strict multi-writer workloads on the auto-commit backends, route
writes through one process.

## A custom backend

Implement the `GraphStore` primitives (`upsert_node`, `create_edge`, `get_node`,
`match_nodes`, `match_edges`, `update_current_edge`, and the rest) and pass your
store to `SelfGraph`. Keep the dialect inside the store. In TypeScript, a Cypher
engine can instead extend `CypherPrimitives` and implement `_run`.

Property keys and `order_by` columns reach the primitives as plain identifiers
(letters, digits, and underscores); the built-in stores reject anything else with
`ValidationError`. A store with a write limit can implement the optional
`check_node_writes(ns, label, rows)` and `check_edge_writes(ns, from_label, to_label, rows)`
(`checkNodeWrites` and `checkEdgeWrites` in TypeScript). SelfGraph calls them
before each write, so a raise leaves that write undone.

## Raw Cypher

The SDK, CLI, and MCP reject queries over 65,536 UTF-8 bytes or 32 levels of
parentheses, brackets, and braces before dispatching to a backend. Delimiters
inside strings, quoted identifiers, and comments do not count toward depth.

`graph.run_cypher()` sends a statement straight to the backend. It sees the
physical storage rather than the typed model, so it is not portable across
backends.

- It is not scoped to the namespace. Filter on `ns` yourself.
- It can write, as can `selfgraph query`. Only the MCP `run_cypher` tool is
  read-only.
- `result.counters` is always empty on Kuzu.
- On Kuzu, both SDKs return a result value in one form, read from its column type. An
  integer, or a `DECIMAL` of at most 15 digits, is a number while a double holds it exactly,
  and is its decimal text beyond that (Python: `INT64`, `UINT64`, `INT128`, and wider
  `DECIMAL` values). A `DATE` is `YYYY-MM-DD`, a timestamp is `YYYY-MM-DDTHH:MM:SS[.ffffff]Z`
  in UTC, an interval is an ISO 8601 duration such as `P1DT2H3M4.5S` (a month counts as 30
  days), a `BLOB` is hex, and a `UNION` is the value it holds.
- The Kuzu Node driver rounds an `INT64` or `UINT64` beyond 2^53, a `DECIMAL` of more than
  15 digits, and a timestamp or interval to milliseconds before the SDK sees it. The
  TypeScript SDK raises [`inexact_value`](errors.md#inexact_value) for the first two,
  naming the column, so `cast(x AS STRING)` it in the query. Timestamps and intervals
  keep only milliseconds there, and a timestamp before 1970 rounds toward 1970. The driver
  does not say which member a `UNION` value holds, so TypeScript raises the same code when
  two members share a driver type, such as `INT64` and `DOUBLE`. A node, relationship, or
  path reads each property with the type its table declares. A `MAP` key keeps Kuzu's text
  in TypeScript, which Python matches except for `INTERVAL` and `BLOB` keys.
- The Kuzu store reopens its connection every 500 statements to free the memory
  Kuzu keeps per statement, so a `CALL` setting or `USE` may not last until a
  later statement. It does not reopen between statements of a typed read or
  while a raw transaction is open.

Every SelfGraph node carries a kind label: `Entity`, `Profile`, `DecisionTrace`,
`DecisionStep`, `Source`, `SourceVersion`, `Chunk`, `Evidence`, `EntityMerge`, or
`EntityMergeEntry` (one source or rewrite of a merge record, so a record stays small when a merge repeats).
The entity type is the `type` property. Neo4j, Memgraph, and FalkorDB also add it
as a second label. HydraDB adds it only when HydraDB accepts it as a label, that is
when it uses ASCII letters, digits, `_`, `.`, or `-`.

| | Neo4j, Memgraph, FalkorDB | Kuzu | HydraDB |
|---|---|---|---|
| Node label | `Entity` and the type, e.g. `Person` | table `N`; kind in `n.label` | `Entity`, and the type when it is a valid HydraDB label |
| SelfGraph id | `n.id` | `n.id` | `n.sid` (`n.id` is an internal integer) |
| Namespace | `n.ns` | `n.ns` | `n.ns` |
| Other fields | properties such as `n.type`, `n.name`, `n.properties_json` | JSON in `n.doc`, read with `json_extract(n.doc, 'name')` | scalar properties such as `n.type`, `n.name`; the full record as JSON in `n.doc` |
| Relation | the relation type, e.g. `[r:WORKS_AT]` | table `R`; type in `r.etype` | `[r:RELATES]`; type in `r.etype` |
| `MATCH (n:Person)` | matches | error, no such table | matches; a type that is not a valid HydraDB label, such as `Big Co`, is rejected as a label, so filter on `n.type` |

- Relations keep every version. Add `r.is_current = true` to read only the
  current one.
- Returned nodes and relationships omit SelfGraph's internal `_lock` counter,
  which Neo4j, Memgraph, and FalkorDB keep on locked nodes. `RETURN n._lock`
  still reads it.
- Kuzu rejects a parameter the statement does not use. Its `json_extract` returns
  JSON text, so a string compares against its quoted form (`'"Person"'`).
- HydraDB runs a narrow openCypher subset. `RETURN` accepts only `alias.property`
  items and `count(*)`, so write `RETURN n.sid`, not `RETURN n`, and `count(*)`,
  not `count(n)`. Match edges by `RELATES` and `r.etype`, not by relation type.
- HydraDB also stores `_SgEntityKey` nodes: an index of every entity's folded
  name, aliases, and external ids, which entity resolution looks up instead of
  reading every entity. They are not SelfGraph records, but carry the entity's
  `ns`. An entity written with raw Cypher is not indexed, so resolution does
  not see it.

These list current `WORKS_AT` edges in the graph's namespace, one per backend
family:

```python
# Neo4j, Memgraph, FalkorDB
await graph.run_cypher(
    "MATCH (a:Person)-[r:WORKS_AT]->(b:Entity) WHERE a.ns = $ns AND r.is_current = true "
    "RETURN a.id AS person, b.id AS company",
    {"ns": graph.namespace},
)

# Kuzu
await graph.run_cypher(
    "MATCH (a:N)-[r:R]->(b:N) WHERE r.ns = $ns AND r.etype = 'WORKS_AT' AND r.is_current "
    "RETURN a.id AS person, b.id AS company",
    {"ns": graph.namespace},
)

# HydraDB
await graph.run_cypher(
    "MATCH (a:Entity)-[r:RELATES]->(b:Entity) WHERE r.ns = $ns AND r.etype = 'WORKS_AT' "
    "AND r.is_current = true RETURN a.sid AS person, b.sid AS company",
    {"ns": graph.namespace},
)
```

## Errors

Store failures raise `StoreError`. Common setup mistakes get a plain message:

| Cause | Message |
|-------|---------|
| Wrong token or password on a Bolt store | `authentication failed for <uri>: check the token/password` |
| Unknown database name | `database '<name>' not found` |
| Nothing speaks Bolt at the URI | `could not connect to <uri>: ...`, after at most 10 s |
| `store="neo4j"` or `cypher` pointed at a HydraDB server | the parse error from `initialize`, ending `if this is a HydraDB server use store 'hydradb'` |
| Another process has the Kuzu database open | the Kuzu lock error, ending `Kuzu allows one process at a time` |
| Kuzu cannot reserve memory for another database | the Kuzu mmap error, ending `pass a smaller max_db_size` |
| A second `KuzuStore` on an open path with other options | `KuzuStore('<path>') is already open with different options: <option> <open> vs <new>` (`ValidationError`) |
| A HydraDB row over the write cap | `HydraDB rejects this write at <n> bytes; ...` |
| A store URI whose user or password has an unencoded `/`, `?`, `#`, `@`, `[` or `]` (brackets around an IPv6 host are fine), or whose user, password or host has a lookalike such as fullwidth `＠` that NFKC turns into one of `/ ? # @ : [ ]` | `the store URI has an unencoded character in its user or password; percent-encode it (/ as %2F, ? as %3F, # as %23, @ as %40, [ as %5B, ] as %5D)` (`ValidationError`, raised before any driver reads the URI) |
| A FalkorDB URL whose user or password has a `%` not followed by two hex digits, or escapes that are not UTF-8 | `the store URI has a malformed percent escape in its user or password; write a literal % as %25 and percent-encode other characters as UTF-8` (`ValidationError`, code `invalid_setting`, field `uri`) |

A URI in these messages, and in the address errors raised before connecting, shows `***` in place of its user and password, as in `redis://***@host:6379`.

More connection messages are in [Errors](errors.md#connections).

### Optional store primitives

Stores may implement `nodes_exist` (`nodesExist` in TypeScript) to check a bounded
group of node ids without decoding documents. Validation falls back to singular
checks when this primitive is unavailable or fails.

`upsert_new_nodes` (`upsertNewNodes`) is an upsert hint for groups read as absent.
It must preserve ordinary upsert behavior, including key and label repair.

Transaction writers may implement `lock_nodes` (`lockNodes`) to acquire locks in
the supplied order, and `lock_and_get_node` (`lockAndGetNode`) to return properties
after acquiring a lock. Stores whose lock is a no-op declare
`lock_refreshes_reads = False` (`lockRefreshesReads = false`); other stores keep
the read after locking.

A store that cannot list every entity may implement `seed_candidates(ns, terms)`
(`seedCandidates` in TypeScript). It returns the stored properties of the entities
whose names hold one of the query words. `retrieve` and `search` then rank only
those candidates with BM25, instead of reading every entity page.

A store that cuts an edge read short, for example at an engine limit, calls
`selfgraph.retrieval.mark_partial()` (`markPartial` in TypeScript) during the read.
Only `match_edges` may come back partial: node reads by id still return every
node that exists.
The `retrieve`, `neighbors`, `find_path`, and impact result of that call then has
`truncated` set to true. `retrieve` and `find_path` leave `truncated` out of their
output when it is false.

For FalkorDB's optional native RESP parser, install `selfgraph[falkordb-fast]`.
The regular `falkordb` extra remains available without it.

## Postgres tables (read-only)

`PgHydraDBStore` reads tables that already live in Postgres. It uses
[pg_hydradb](https://github.com/hydra-db/hydradb/tree/main/crates/pg-hydradb),
a Postgres extension that keeps an index of the links between your tables.
A row of a vertex table is an entity. A row of an edge table is a current relation
with one version. The tables stay the source of truth: the store never writes.

You do the setup. Self Graph never changes anything in your database.

1. Build Postgres 17 with pg_hydradb. Save this as `Dockerfile`:

   ```dockerfile
   FROM postgres:17-bookworm AS build
   RUN apt-get update && apt-get install -y --no-install-recommends build-essential curl \
       ca-certificates pkg-config libclang-dev clang postgresql-server-dev-17
   RUN curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.99.0
   ENV PATH=/root/.cargo/bin:$PATH
   ARG HYDRADB_REF=58390740c6d7f0b2f572b5c0c0170ef59da4a3c5
   RUN mkdir /src && curl -sSfL "https://codeload.github.com/hydra-db/hydradb/tar.gz/${HYDRADB_REF}" \
       | tar -xz -C /src --strip-components 1
   WORKDIR /src/crates/pg-hydradb
   RUN PGRX_PG_CONFIG_PATH=/usr/lib/postgresql/17/bin/pg_config \
       cargo build --release --locked --no-default-features --features pg17

   FROM postgres:17-bookworm
   COPY --from=build /src/crates/pg-hydradb/target/release/libpg_hydradb.so /usr/lib/postgresql/17/lib/pg_hydradb.so
   COPY --from=build /src/crates/pg-hydradb/pg_hydradb.control /src/crates/pg-hydradb/sql/pg_hydradb--0.1.0.sql \
       /usr/share/postgresql/17/extension/
   ```

   Then start it:

   ```sh
   docker build -t pg-hydradb .
   docker run -d --name pg-hydradb -e POSTGRES_PASSWORD=owner -p 5433:5432 pg-hydradb
   ```

   Port 5433 keeps it clear of a Postgres that already runs on this machine.
   `HYDRADB_REF` is hydradb v0.5.0, the commit that CI tests this store with.
   pg_hydradb 0.1.0 is a preview: to change the commit, drop the graph, build
   again, and register the graph again. On a server you run yourself,
   `just pg-install 17` in the hydradb repository at that commit installs the
   extension instead. Hosted Postgres services do not offer
   pg_hydradb, so use a copy of the tables in a Postgres you control.

2. Register the graph and create a login that can only read. Run this as the
   table owner, for example with `docker exec -i pg-hydradb psql -U postgres`:

   ```sql
   CREATE EXTENSION pg_hydradb;
   CREATE TABLE people (id bigint PRIMARY KEY, full_name text);
   CREATE TABLE companies (slug text PRIMARY KEY, name text NOT NULL);
   CREATE TABLE employment (id bigint PRIMARY KEY,
     person_id bigint NOT NULL REFERENCES people, company_slug text NOT NULL REFERENCES companies);
   INSERT INTO people VALUES (1, 'Ann Lee'), (2, 'Bob Stone');
   INSERT INTO companies VALUES ('acme', 'Acme'), ('globex', 'Globex');
   INSERT INTO employment VALUES (10, 1, 'acme'), (11, 2, 'globex');
   SELECT hydradb.create_graph('work',
     '[{"label": "person", "table": "public.people", "key": "id"},
       {"label": "company", "table": "public.companies", "key": "slug"}]',
     '[{"label": "works_at", "table": "public.employment", "key": "id",
        "source": "person_id", "source_label": "person",
        "target": "company_slug", "target_label": "company"}]');
   CREATE ROLE reader LOGIN PASSWORD 'reader-pw';
   GRANT SELECT ON people, companies, employment TO reader;
   ```

3. Install the extra and connect:

   ```sh
   pip install "selfgraph[postgres]"
   ```

   ```python
   import asyncio

   from selfgraph import SelfGraph
   from selfgraph.stores.pg_hydradb import PgHydraDBStore


   async def main():
       store = PgHydraDBStore("postgresql://reader:reader-pw@127.0.0.1:5433/postgres", graph="work")
       async with SelfGraph(store) as graph:
           print(await store.draft_schema())
           print((await graph.retrieve("who works at Acme")).context)
           print(await graph.neighbors("company:acme"))


   asyncio.run(main())
   ```

   In TypeScript, install the `pg` driver next to the SDK:

   ```sh
   npm install @hydradb/selfgraph pg
   ```

   ```ts
   import { PgHydraDBStore, SelfGraph } from "@hydradb/selfgraph";

   const store = new PgHydraDBStore("postgresql://reader:reader-pw@127.0.0.1:5433/postgres", { graph: "work" });
   const graph = new SelfGraph(store);
   console.log(await store.draftSchema());
   console.log((await graph.retrieve("who works at Acme")).context);
   await graph.close();
   ```

   The TypeScript options are `graph`, `names`, `statementTimeout`, `seedLimit`,
   and `poolSize`.

   The CLI and the MCP server take the same store from settings. The URI holds
   the login, and `database` names the pg_hydradb graph. The MCP server also
   needs its extra, `pip install "selfgraph[postgres,mcp]"`:

   ```sh
   selfgraph --store postgres --uri postgresql://reader:reader-pw@127.0.0.1:5433/postgres \
     --database work retrieve "who works at Acme"
   selfgraph --store postgres --uri postgresql://reader:reader-pw@127.0.0.1:5433/postgres \
     --database work mcp --read-only
   ```

**Ids and names.** An entity id is the vertex label and the row key:
`person:1`, `company:acme`. A relation id is `relation:<edge label>:<key>`, such
as `relation:works_at:10`. The entity type and the relation type come from the
labels, as `Schema.from_tables` names a table (`person` is `Person`, `works_at`
is `WORKS_AT`); an edge table with a `kind` column uses each row's kind.
`draft_schema()` returns these types as a schema, with each table as a synonym and
a mapping. An entity's name is its display column: pass `names={"person":
"full_name"}`, or the store takes the first text column called `name`,
`full_name`, `display_name`, `title`, `label`, `login`, or `username`, else the
first text column. A row whose name is NULL shows its key. A store serves one
namespace (`namespace=`, default `default`; the CLI and MCP pass theirs), so two
graphs with different namespaces cannot share one store.

**What works.** `retrieve` from a question or from `entity_ids`, `neighbors`,
`find_path`, `entities.get`, `entities.find`, and `relations.get`. Each read sees
the rows as they are now: pg_hydradb's triggers update its link index in the same
transaction as the application's write.

**What is refused.** Every write raises `StoreError` with code `read_only_store`.
A read that lists or counts every row (`entities.list`, `relations.list`,
`check_answerable`, `namespaces`, `suggest_schema`) or runs Cypher raises code
`unsupported_read`; `readiness` reports the graph ready with no counts.
`check_answerable` is refused even when you pass a schema, because it reads every
entity and relation to judge a question, and this store reads rows only by id,
by name, or by a walk from known rows. A graph that is not registered, is paused for
`hydradb.refresh_graph`, or that the login cannot read fails `initialize` with code
`graph_unavailable`. When a registered table, column, or schema is renamed while
the store is open, the next read reads the registration again and tries once
more; if that also fails, it raises `graph_unavailable` and says that the graph
changed. A query that runs past `statement_timeout` (10 s by default)
raises `TransientError` with code `store_busy`.

**What the store runs.** Every statement is fixed in the code. Values are always
bound parameters, and table and column names come only from the pg_hydradb
registry, quoted. Each connection starts with `default_transaction_read_only=on`
and the `statement_timeout`, and the pool runs no reset statement. The URI cannot
turn these off: the store applies its settings after any `options` in the URI,
and ignores a `statement_timeout` in the URI. A connection attempt stops after
60 seconds. The statements
are:

- reads of `hydradb.graphs`, `hydradb.graph_vertex_tables`, and
  `hydradb.graph_edge_tables`, with the catalog rows that name their tables and
  columns;
- `hydradb.reachable_edges(graph, seeds, options)` for one hop at a time;
- `SELECT <key>, <columns> FROM <registered table> WHERE <key> = ANY(...)`;
- `SELECT <key>, <name> FROM <registered table> WHERE <name> ILIKE $1 LIMIT $2`,
  once per table and query word, to find the rows a question names. Up to
  `pool_size` (4) of these run at the same time.

The name lookup reads up to `seed_limit` (200) rows per table and word. A
trigram index makes it fast on a large table:

```sql
CREATE EXTENSION pg_trgm;
CREATE INDEX people_full_name_trgm ON people USING gin (full_name gin_trgm_ops);
```

**Limits.** One hop reads at most 5,000 edges per row, pg_hydradb's limit; a row
with more edges is read partially and the result has `truncated` set to true.
pg_hydradb still loads every edge of such a row, about 0.5 s for 50,000 edges.
pg_hydradb refuses walks for a login that row-level security applies to. An edge
label or kind whose type Self Graph keeps for its own edges (such as `prefers` or
`has_profile`) fails with `graph_unavailable`; register it under another label. An
edge row whose kind gives such a type, or no valid type, is left out of reads, and
the result has `truncated` set to true. Name
lookups use Postgres `ILIKE`, so a spelling that differs only by full Unicode case
folding (`ß` and `ss`) is not found. A text key that is not already in id form
(it has capitals, spaces, or a `%`) is percent-escaped in its id: the key
`ACME Corp` of the `company` label gives `company:%41%43%4d%45%20%43orp`. Use ids
as reads return them. Rows carry no other properties, sources, or history.
