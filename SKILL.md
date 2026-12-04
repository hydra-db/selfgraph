---
name: selfgraph
description: Use the SelfGraph SDK (Python or TypeScript) to build and query a knowledge graph from text. Use this when a task needs to turn documents or notes into a graph of entities and relationships, extract structured facts with an LLM, give an agent persistent memory (entity preferences and decision traces), version facts as they change over time, or retrieve graph-grounded context (source passages plus relationships) for RAG and question answering. Covers ingestion (insert.text and insert.facts), typed CRUD over entities, relations, preferences, and decisions, keyword plus graph retrieval, and running against any graph backend (Neo4j, Memgraph, FalkorDB, Kuzu, HydraDB). Reach for this whenever the task mentions a knowledge graph, graph memory, entity or relationship extraction, or graph-grounded retrieval with SelfGraph.
---

# SelfGraph

SelfGraph is a Python and TypeScript SDK that turns unstructured text into a queryable, versioned knowledge graph. The SDK owns all the logic (merge, versioning, id derivation, validation); a pluggable store holds the graph (Neo4j, Memgraph, FalkorDB, embedded Kuzu, or HydraDB).

Properties to rely on:

- Every method is async, so `await` SDK calls (`SyncSelfGraph` is the same API without `await`).
- Ids are deterministic and every insert is an idempotent upsert, so re-inserting a fact does not duplicate it or bump a version.
- Relations and preferences are versioned: changing them creates a new revision and keeps the history. Decisions are updated in place.
- Every graph has a `namespace` (default `"default"`); reads and writes never cross namespaces, so keep one per tenant. `graph.namespaces()` lists the store's namespaces with entity and relation counts.
- Retrieval is lexical (BM25 and substring) plus graph traversal by default; passing a caller-supplied `embedder=` adds an optional embeddings seed tier. Out of scope by design: a vector store, a bundled embedding model, and GraphRAG.

## Install

```bash
pip install selfgraph                  # Neo4j, openCypher, HydraDB, CRUD, facts insert, BM25 seeding
pip install "selfgraph[llm]"           # LLM extraction for insert.text
pip install "selfgraph[ner,tokenizer]" # LLM-free spaCy extraction, token budgeting
pip install "selfgraph[falkordb,kuzu]" # those backends; kuzu is embedded, no server
pip install "selfgraph[all]"           # llm, ner, tokenizer, falkordb, kuzu, mcp
```

## Quick start

```python
import asyncio
from selfgraph import LLMConfig, Neo4jStore, SelfGraph


async def main():
    async with SelfGraph(
        store=Neo4jStore("bolt://localhost:7687", auth=("neo4j", "password")),
        llm=LLMConfig(provider="openai", model="gpt-4o-mini"),
    ) as graph:
        await graph.insert.text("Acme acquired Beta Corp in 2021. Jane Doe led the deal.", source_id="doc1")
        acme = await graph.entities.get("company:acme")
        result = await graph.retrieve("who led the Acme acquisition")
        print(result.context)


asyncio.run(main())
```

`async with` initializes on entry and closes on exit (the store also initializes lazily on first use). Closing a graph closes its store, so build a new store for each `SelfGraph`. `llm=` is only needed for `insert.text`.

## Ingesting data

```python
res = await graph.insert.text(text, source_id="doc1", metadata={"url": "..."}, event_time=None)
```

`res` has `entities`, `relations`, `preferences`, `decisions`, `merges`, and `warnings`. Extraction chunks the text and writes Source, SourceVersion, and Chunk provenance; with a `source_id`, `retrieve()` can return the source passages. Without an LLM, `insert.text` falls back to spaCy NER (the `ner` extra) or a regex pass, which mislabel more and flag themselves in `res.warnings`.

To keep a set of texts in step, such as a folder of notes, `await graph.insert.sync({"notes/a.md": text, ...}, remove_missing=True)` extracts only the sources whose text changed. Each entry in `result.sources` is `unchanged`, `added`, `updated`, or `removed`; a removed source's relations are retired as `replace_source` retires them, and nothing is deleted. CLI `selfgraph sync DIR [--watch]`, MCP `sync_folder` (only inside the server's working directory). See `docs/inserting.md`. Pass `chunking="markdown"` to either call to split markdown on its headings: each chunk keeps its heading path as `section`, and `retrieve()` shows it as a `SOURCE | [section: ...]` line atop the passage.

For structured facts, skip extraction (no LLM, deterministic):

```python
await graph.insert.facts(
    {
        "entities": [
            {"id": "company:acme", "type": "Company", "name": "Acme"},
            {"type": "Company", "name": "Beta Corp"},  # id derived: company:beta
        ],
        "relations": [
            {
                "from_entity": "company:acme",
                "type": "ACQUIRED",
                "to_entity": "company:beta",
                "properties": {"year": 2021},
            },
        ],
        "preferences": [],
        "decisions": [],  # each: title, optional steps (relation ids, default [])
    },
    source_id="import-1",
)
```

`await graph.export_facts()` (CLI `selfgraph export facts [FILE]`) returns the namespace's current entities, relations (with evidence and `certifications`), preferences, and decisions in this shape, each list ordered by id. Inserting it into an empty namespace, with `placeholders=True` when it names placeholders, and exporting again gives the same JSON.

No passages are created, so retrieval over these facts is relationships-only. Unknown keys in facts, schema, `instructions`, or `prompts` raise `ValidationError` naming the closest valid key (`unknown key 'entites' in facts; did you mean 'entities'?`).

Every entity a relation, preference, or decision names must be in the facts or the graph, or the batch fails with `relation endpoint not found`. When another source will describe it later, pass `placeholders=True` (CLI `--placeholders`, MCP `placeholders`): each missing reference is stored as an entity with `placeholder: true`, typed and named from its id (`person:jane-doe` is `person` / `jane doe`), and reported as a `placeholder_created` warning. Inserting an entity with that id later fills it in and keeps its relations. `entities.list(placeholder=True)` and the `unresolved_placeholder` readiness lint show what is still unresolved.

Id rules:

- An omitted entity id is `type:canonical-name` (`entity_id(type, name)` computes it; organization-like types drop `The` and suffixes like `Inc`). Relation ids are hashes (`relation_id(from, type, to)`).
- An explicit entity id is lowercased with whitespace runs hyphenated (`Person:Jane Doe` is `person:jane-doe`), keeps punctuation, must be `type:name` with both parts non-empty, and must carry the entity's type as its prefix (`id 'company:x' does not match type 'Person'`). With a schema, an alias-form prefix (`org:acme` for alias `org` of `Company`) is rewritten to the canonical id.
- An explicit id is never re-derived from the name, so `person:jane` named `Jane Doe` and a later `Jane Doe` without an id are two entities unless a resolver merges them. Pass explicit ids when you need to reference a fact later, such as in decision `steps`.
- Entity types may contain only letters, digits, spaces, `_`, `-`, and `.`. Property keys cannot be empty or whitespace. Aliases are trimmed, and a blank alias or one equal to the entity's name (ignoring case) is dropped.

## Schema (optional)

A `schema` on the graph or on one insert declares the entity and relation types you expect. It is SDK-only (nothing is written to the backend), guides `insert.text` extraction, and validates every write, including entity and relation `create` and `update` and so the CLI and MCP tools.

```python
from selfgraph import Schema

schema = Schema(
    entities=[
        {"name": "Person", "aliases": ["user"], "properties": [{"name": "age", "type": "integer", "required": True}]},
        {"name": "Manager", "parent": "Person"},
        {"name": "Company", "aliases": ["org"]},
    ],
    relations=[{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}, "to": {"types": ["Company"]}}],
)
res = await graph.insert.facts(facts, schema=schema)
for w in res.warnings:
    print(w.code, w.message)
```

`schema_mode` is `"warn"` (default: violations go to `res.warnings`, or for `create` and `update` to the `selfgraph` logger, and the write proceeds), `"strict"` (a violation raises `ValidationError` before writing, except that `insert.text` drops each off-schema extracted item with a `dropped_off_schema` warning; strict needs a schema), or `"off"`. A per-insert `schema` or `schema_mode` overrides the graph's. Type and relation aliases are rewritten to the canonical name before ids are derived, and a child type inherits its `parent`'s properties and satisfies its endpoints.

`max_count` is also checked against the stored graph as a contradiction: `contradiction="warn"` (default) keeps both with a `contradiction` warning, `"supersede"` retires the oldest current relations (by `event_time`, else write time) until the cap holds, and `"off"` skips the check. Set it on the graph or per `insert.text`, `insert.facts`, or `relations.create`. A retired relation has `is_current=False`, `invalidated_at`, and `invalidated_by`; `relations.get` returns `None` for it and `relations.list` hides it unless `include_invalidated=True`; creating it again reasserts it (ranking details in `docs/schema.md`).

`Schema.from_neo4j_ontology(data)` and `schema.to_neo4j_ontology()` convert to and from the Neo4j graph schema JSON that neo4j-graphrag uses. See `docs/schema.md`.

`await graph.suggest_schema(extend=False, min_count=1)` (CLI `selfgraph schema suggest`, MCP `suggest_schema`) drafts a schema from the stored entity types, their properties with inferred types and `required` flags, and each relation type's endpoint types, leaving out placeholders. `extend=True` returns only what the graph schema does not declare yet.

## Entity resolution (optional)

`resolver` on the graph or one insert folds a new entity into an existing one that names the same thing. `"exact"` (default) merges nothing beyond derived ids; `"default"` merges on an id match, a shared external id, or a case-folded name or alias match; `"fuzzy"` adds same-type names at 0.92 similarity or above, guarded so differing numbers, initials, or generational suffixes never merge; `"llm"` (needs `llm=`) also asks the LLM about names in `[0.8, 0.92)`. Only entities without an explicit `id` whose derived id is not stored are candidates, and each is offered only entities of compatible types (schema `parent` counts). The survivor keeps its id, name, type, and values; the absorbed entity adds aliases and fills missing external ids and properties.

```python
res = await graph.insert.facts(facts, resolver="default")
res.merges  # one MergeRecord per merge; warning code "entity_merged"
await graph.entities.merges("company:acme")  # Page[MergeRecord]
await graph.entities.unmerge(res.merges[0].id)  # recreate the absorbed entity, move its refs back
await graph.entities.merge("company:acme", "company:acme-widgets")  # merge two stored entities, reason "manual"
```

See `docs/resolution.md`.

## Entities

```python
e = await graph.entities.create(
    "Acme", "Company", aliases=["Acme Inc"], external_ids={"crunchbase": "acme"}, properties={"stage": "seed"}
)
await graph.entities.get("company:acme")  # None when missing
await graph.entities.list(type="Company", name=None, limit=50, cursor=None)  # Page: items, next_cursor
await graph.entities.find("acme inc", type="Company", fuzzy=False, limit=10)  # [{entity, score, matched}]
await graph.entities.update("company:acme", properties={"stage": "series-a"})
await graph.entities.update_many([{"id": "company:acme", "name": "Acme Inc"}])  # one write for many
await graph.entities.delete("company:acme")
await graph.entities.delete_many(["company:acme", "person:jane"])  # skips unknown ids
```

`create` takes `name` then `type` and raises `ConflictError` for an existing id. `update` merges properties, aliases, and external ids (`remove_properties`, `remove_aliases` drop entries); it cannot change the type, which is part of the id. `find` returns the entities a name or alias could mean, ignoring case, by the rules resolution merges with; `fuzzy` adds names at 0.92 similarity or above; `find(external_id={"crm": "42"})` matches one external id exactly instead. Use it to get an id from a name or another system's id. CLI: `selfgraph entity find NAME`; MCP: `find_entities`. `delete` cascades to the entity's relations, preferences, evidence, and the decision traces that reference it; a decision that only lists it as an alternative drops that alternative.

## Relations (versioned)

```python
r = await graph.relations.create("person:jane", "WORKS_AT", "company:acme", properties={"title": "CEO"})
await graph.relations.get(r.id)
await graph.relations.list(from_entity="person:jane", type=None, to_entity=None)
await graph.relations.update(r.id, set_properties={"title": "Chair"})
await graph.relations.update_many([{"id": r.id, "set_properties": {"title": "Chair"}}])  # one write for many
await graph.relations.versions(r.id)  # newest first
await graph.relations.delete(r.id)
await graph.relations.delete_many([r.id])  # skips unknown ids
```

`update` makes a new revision. Endpoints and type are immutable; create a new relation to change them.

## Preferences (agent memory)

```python
p = await graph.preferences.create("person:jane", "database", "company:acme", stance="preference", strength=0.9)
await graph.preferences.list("person:jane", key=None, stance=None)
await graph.preferences.update(p.id, strength=1.0)
await graph.preferences.update(p.id, clear=["strength", "about_entity"])
await graph.preferences.delete(p.id)
```

`create` takes `subject_entity`, `key`, then `value_entity` (an existing entity). `stance` is `"preference"` or `"disinterest"`. In `update`, `None` keeps a field; `clear` removes `strength`, `about_entity`, or `event_time`.

## Decision traces

```python
await graph.decisions.create(
    "Pick the database",
    steps=[r1.id, r2.id],  # relation ids, optional
    actor_entity="person:jane",
    outcome_entity="company:acme",
    alternative_entities=["company:other"],
    rationale="Needs temporal history.",
    id="decision:db",
)
await graph.decisions.list(actor_entity="person:jane", status=None)
await graph.decisions.update("decision:db", status="reversed")
await graph.decisions.delete("decision:db")
```

In `update`, an explicit `None` clears `actor_entity`, `summary`, `rationale`, `outcome_entity`, or `event_time`, and so does naming it in `clear`, which also empties `alternative_entities` or `steps`.

## Retrieval

```python
result = await graph.retrieve(
    "who led the Acme acquisition", strategy="bfs", depth=3, k=20, max_nodes=200, budget_tokens=3000, as_of=None
)
result.context  # passages, relationships, preferences, decisions, nearest first; ready for a prompt
result.seeds  # entities matched from the query, with scores
result.subgraph  # entities, relations, preferences, decisions collected
```

Holding entity ids already (from `entities.find`)? Pass `graph.retrieve(entity_ids=["service:auth"], depth=2)` instead of a query (TypeScript: `graph.retrieve(null, { entity_ids: [...] })`): the ids are the seeds at score 1, canonicalized like `neighbors`, all kept whatever `k` is, and a missing one raises `NotFoundError`. Pass a query or `entity_ids`, not both. CLI: `selfgraph retrieve --entity ID` (repeatable); MCP: `retrieve` with `entity_ids`.

To cite, pass `numbered=True`: each context record gets `#n` in its header (`GRAPH #3 | ...`) and `result.evidence` lists `{n, kind, id, text}`. Have the model cite `[n]`, then `await graph.check_citations(answer, result)` returns `ok`, `unknown` numbers, `uncited` sentences, and `unsupported` cited sentences with the numbers or capitalized names their records lack. No LLM. CLI: `retrieve --numbered`, `check-citations ANSWER_FILE --evidence FILE`; MCP: `retrieve` `numbered`, `check_citations`.

`strategy` is `"bfs"`, `"dfs"`, or `"ppr"` (personalized PageRank). `depth` is hops from each seed, `k` the max seeds, and `max_nodes` caps the subgraph; `budget_tokens` trims only `result.context`. `as_of` (a datetime, ISO 8601 text, or a relative time such as `7d`; no offset means UTC) reads the graph as it was at that valid time (`event_time`, else write time). Seeding scores every entity in two id-ordered passes, so its cost grows linearly with the graph. `rerank="lexical"` (or `"embeddings"` with an `embedder=`) reorders the context records by relevance to the query before the budget cuts them; it is `off` by default. See `docs/retrieval.md`.

`await graph.search("charge card", types=["Function"], kinds=["entity"], k=20)` ranks entities (by the seeding tiers) and source passages (BM25 over chunk text) for a query with no walk and no context: `result.hits` lists `{kind, id, score, matched, entity | passage}`, best first, then by id, and `rerank` rescores them. Matching splits camelCase words, so `charge card` finds `chargeCard` and `charge_card`. Use it to get ids; use `retrieve` for context to answer from. CLI: `selfgraph search QUERY [--type T] [--kind entity|passage]`; MCP: `search`.

## Navigating from a known entity

```python
near = await graph.neighbors("company:acme", depth=2)  # within 2 hops, nearest first
impact = await graph.neighbors("service:auth", direction="in", types=["DEPENDS_ON"])  # what depends on it
path = await graph.find_path("person:ann", "company:globex")  # one shortest path, or found=False
```

Use these instead of `retrieve` when you already hold an entity id (from `entities.find`, a `retrieve` seed, or a previous result) and need its surroundings or a connection, not context for a question. `neighbors` takes `depth` (1 to 4), `direction` (`"out"`: what it points at, `"in"`: what points at it, `"both"`), `types`, and `limit`; the result has `start`, `neighbors` (`{entity, distance}`, ordered by distance then id), the `relations` walked, and `truncated`. `find_path` takes `max_depth` (1 to 4), `direction` (default `"both"`, since extracted relations point either way), and `types`; its `steps` are `{relation, direction, entity}`, and ties go to the lowest ids. Both walk current relations, take `as_of` and `known_at` like `retrieve`, skip deleted entities, and raise `NotFoundError` for a missing start or end. CLI: `selfgraph neighbors ID`, `selfgraph path FROM TO`; MCP: `neighbors`, `find_path`.

To show a walk to a person, `neighbors_mermaid(result)` or `neighbors_dot(result)` (TypeScript `neighborsMermaid`, `neighborsDot`) renders a neighbors or path result as a Mermaid or DOT diagram; CLI: `--format mermaid|dot` on `neighbors` and `path`.

## Maintenance (explicit, never automatic)

```python
await graph.maintenance.decay(half_life_days=30, dry_run=False)
plan = await graph.maintenance.prune(min_relevance=0.05)
await graph.maintenance.prune(older_than=cutoff, types=["Session"], dry_run=False)
await graph.maintenance.dedupe_relations(dry_run=False)
groups = await graph.maintenance.duplicate_entities(type="Company")  # [{entities, reason, confidence}]
```

`decay` stores a `relevance` score in `[0, 1)` on entities and current relations without a new version; retrieval uses it only to break seed ties. `prune` needs `min_relevance` or `older_than` and deletes through the normal cascades. `dedupe_relations` merges parallel relations with the same endpoints and type into the lowest id, moving decision steps to the survivor; it never deletes a decision. All three are dry runs unless `dry_run=False` (CLI `--apply`). `duplicate_entities(type=None, threshold=0.92, limit=100)` is read only: it groups stored entities the fuzzy default resolver would merge (shared external id, name or alias match, or a similar name `distinct_names` keeps together, so `Project 12` and `Project 13` never pair), highest confidence first; pass two ids of a group to `entities.merge`. CLI `selfgraph maintenance duplicate-entities`, MCP `maintenance_duplicate_entities`. `rename_type(old, new, dry_run=True)` gives every entity of type `old` the type `new` and id `<new>:<name part>`, moving its relations (every version), preferences, decisions, evidence, and merge records to the new id; a new id already stored is listed in `conflicts` and the apply raises `ConflictError` before writing. `kind="relation"` renames a relation type instead, keeping every version and deriving its ids again. CLI `selfgraph maintenance rename-type OLD NEW [--relation] --apply`, MCP `maintenance_rename_type`. `migrate_attributes(type, action, from_key=None, to_key=None, key=None, value=None, dry_run=True)` renames, drops, or defaults entity properties in the namespace. Rename clashes keep both keys and report entity ids. Null counts as present. CLI `selfgraph maintenance migrate-attributes TYPE ACTION` takes `--from-key`, `--to-key`, `--key`, `--value` (JSON or text), and `--apply`. MCP `maintenance_migrate_attributes` is destructive, idempotent, and excluded in read-only mode. TypeScript uses `migrateAttributes(type, action, options)`. See `docs/maintenance.md`.

## Code

```python
result = await graph.code.index("./myapp", languages=["python"], remove_missing=True)  # code extra
```

`graph.code.index` parses a codebase into `File`, `Module`, declaration (`Function`, `Method`, `Class`, ...), and `CallSite` entities linked by `CONTAINS`, `USES_MODULE`, and `CALL_SITE`, plus `IMPORTS` and `REEXPORTS` between files, `CALLS` and `CONSTRUCTS` where scopes, imports, and receiver types determine a call's target, and `EXTENDS` and `IMPLEMENTS` from a type to its bases, and `EXPOSES` from an HTTP route's handler to its `Endpoint` (`endpoint:<METHOD> <path>`), and `REQUESTS` from a client call with a literal URL to the one endpoint it matches, each with evidence quoting the file. Ids look like `file:<path>` and `function:<path>:<qualified name>`. Each file is a source: a rerun writes only changed files (`unchanged` costs nothing), and `remove_missing` retires deleted ones. CLI `selfgraph code index DIR... [--watch]` (and `selfgraph code hook install [DIR...]` to reindex on each commit, merge, and checkout), MCP `index_code` (local roots inside the server's working directory or remote git URLs). Remote roots accept `ref` in both SDKs and MCP, or `--ref` on the CLI, fetch a fresh depth 1 checkout, prefix sources with the repository name, and clean up after indexing. MCP resolves file URLs before fetching and rejects sources outside its working directory, including symlink and `.git` pointer escapes. SDK and CLI file URLs remain user controlled. Local roots never fetch; `--watch` requires local roots. Walk it with `neighbors` and `find_path`. For the impact of a change, `graph.code.impact(id)` follows `CALLS` and `CONSTRUCTS` inward to a fixpoint, past the 4 hop cap (`direction="out"` for callees, `types`, `max_depth`, `limit` 500, `as_of`, `known_at`); `reached` lists `{entity, distance, via}` nearest first, then by id. CLI `selfgraph code impact ID [--out] [--depth N]`, MCP `code_impact`. See `docs/code.md`.

Recognized literal model declarations also produce `Table` entities and `MAPS`, `READS`, `WRITES` relations. Table access uses exact convention names and resolved receivers; see `docs/code.md` for supported conventions.

## Backends

```python
from selfgraph import CypherStore, FalkorDBStore, HydraDBStore, KuzuStore, Neo4jStore

Neo4jStore("bolt://localhost:7687", auth=("neo4j", "password"), database=None)
CypherStore("bolt://localhost:7687", auth=("user", "password"))  # Memgraph and other Bolt engines
FalkorDBStore(host="localhost", port=6379)  # falkordb extra
KuzuStore("graph.kuzu")  # kuzu extra, embedded, one process at a time
HydraDBStore("bolt://127.0.0.1:7687", auth=("neo4j", "<token>"))  # HydraDB 0.5.0 or newer
```

For the local HydraDB server address and token setup, see [Run HydraDB locally](https://github.com/hydra-db/selfgraph/blob/main/docs/quickstart.md#run-hydradb-locally).

SDK behavior is identical across backends. To target another database, implement the `GraphStore` primitives. `await graph.run_cypher(query, params)` is a backend-specific escape hatch: it can write, is not namespace-scoped, and sees each backend's physical layout.

## CLI and MCP

```bash
selfgraph init
selfgraph insert text "Acme acquired Beta."
selfgraph entity get company:acme
selfgraph retrieve "who led the acquisition" --context-only
selfgraph mcp
```

`selfgraph mcp` serves 55 tools over stdio that mirror the SDK (listed in `docs/mcp.md`), or over streamable HTTP at `/mcp` with `--transport http`, `--host` (default `127.0.0.1`), `--port` (default 8765), and `--token` or `SELFGRAPH_MCP_TOKEN` (a bearer token, required for a host that is not loopback). Configure with flags or `SELFGRAPH_STORE`, `SELFGRAPH_URI`, `SELFGRAPH_AUTH`, `SELFGRAPH_DATABASE`, `SELFGRAPH_NAMESPACE`, `SELFGRAPH_LLM_PROVIDER`, `SELFGRAPH_LLM_MODEL`, `SELFGRAPH_LLM_API_KEY`, `SELFGRAPH_LLM_BASE_URL`, `SELFGRAPH_LLM_TIMEOUT`, `SELFGRAPH_LLM_CONCURRENCY`, `SELFGRAPH_SCHEMA`, `SELFGRAPH_SCHEMA_MODE`, `SELFGRAPH_RESOLVER`, `SELFGRAPH_CONTRADICTION`, `SELFGRAPH_LEVEL`, `SELFGRAPH_MAX_TIER`, `SELFGRAPH_INSTRUCTIONS`, and `SELFGRAPH_PROMPTS`. With no store and no URI they use the default embedded store. Time arguments are ISO 8601 text, where no offset means UTC, or a relative time: a positive whole number of `m`, `h`, `d`, or `w` before now, such as `7d`. The MCP `run_cypher` tool is read-only and not namespace-scoped, so filter on `ns`. `list_namespaces` lists the graphs in the store with their counts, and `use_namespace` switches every tool to another one on the same connection, without a restart. `selfgraph mcp --read-only` (or `SELFGRAPH_READ_ONLY=1`) serves only the read tools and `use_namespace`, 30 in all. CLI exit codes: 0 success, 1 runtime failure, 2 invalid input, 130 interrupted, 141 closed stdout (`docs/cli.md`).

## Errors

Every error is a `SelfGraphError` with a stable `code`, a `hint` that says how to repair it, `retryable`, a `docs` link, an `agent_guide` path to the same section in the installed package (`errors.md`, beside this file), and `field` when one argument, key, or setting is at fault. Branch on `code`, never on the message text, and follow the `hint`. The CLI prints the code, message, command, field, hint, and both links on stderr. An MCP error result is `{error, error_type, code, field, hint, retryable, docs, agent_guide, tool}`; after the first error of a code in a session it leaves out `hint`, `docs`, and `agent_guide`.

- Retry the same call only when `retryable` is true (`write_conflict`, `store_busy`). Inserts are idempotent upserts, so a retry never duplicates data.
- Setup codes (`store_unreachable`, `store_locked`, `store_auth_failed`, `wrong_engine`, `invalid_setting`, `missing_package`) do not clear on retry; fix the setup the message names.
- Fix what the hint names. Do not turn a check off to make an error go away: lowering `level`, switching schema mode, uncertifying a relation, or dropping a value is the user's decision.
- `not_found` names the namespace and, for an entity id, the closest existing id. Check both before creating anything.
- Insert warnings have codes too (`docs/errors.md#warning-codes`); the CLI and MCP server show each code's hint the first time it appears.

## TypeScript

`npm install @hydradb/selfgraph` (Node 20+) gives the same API in pure TypeScript over the same graph. Methods are camelCase and options go in a trailing object; model fields and option keys keep their Python names.

```ts
import { KuzuStore, SelfGraph } from "@hydradb/selfgraph";

const graph = new SelfGraph(new KuzuStore("graph.kuzu"), { namespace: "default" });
await graph.insert.facts({ entities: [{ type: "Company", name: "Acme" }] });
const result = await graph.retrieve("Acme", { strategy: "ppr", max_nodes: 50 });
await graph.runCypher("MATCH (n) RETURN count(n) AS n");
await graph.close();
```

Optional features are peer packages: `kuzu`, `falkordb`, `ai` plus an `@ai-sdk/*` provider, `js-tiktoken`, and `@modelcontextprotocol/sdk`. `llm` takes an `LLMConfig`, an AI SDK model object, or an `LLMClient`. There is no spaCy path and no sync client. In an update, `null` clears a decision field but keeps a relation or preference field. See `docs/typescript.md`.
