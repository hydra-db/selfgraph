<p align="center">
  <img src="https://raw.githubusercontent.com/hydra-db/selfgraph/main/assets/logo.png" alt="SelfGraph" width="92" />
</p>

<h1 align="center">SelfGraph</h1>

<p align="center">
  <b>Turn unstructured text into a queryable, versioned knowledge graph.</b><br/>
  One SDK for graphs and ontologies, over any graph database, in Python and TypeScript.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/python-3.10%2B-3776AB?logo=python&logoColor=white" alt="Python 3.10+" />
  <img src="https://img.shields.io/badge/node-20%2B-3178C6?logo=typescript&logoColor=white" alt="TypeScript, Node 20+" />
  <img src="https://img.shields.io/badge/license-Apache--2.0-3DA639" alt="License Apache-2.0" />
  <a href="https://pepy.tech/projects/selfgraph"><img src="https://static.pepy.tech/personalized-badge/selfgraph?period=total&amp;units=INTERNATIONAL_SYSTEM&amp;left_color=BLACK&amp;right_color=GREEN&amp;left_text=downloads" alt="PyPI Downloads" /></a>
  <a href="https://discord.gg/HcBKJHXmnu"><img src="https://img.shields.io/badge/Discord-join-5865F2?logo=discord&logoColor=white" alt="Discord" /></a>
</p>

## Before you start

You need Python 3.10 or newer (`python3 --version`). TypeScript needs Node 20 or newer; see [typescript/README.md](https://github.com/hydra-db/selfgraph/blob/main/typescript/README.md).
Install into an isolated environment, not the system Python. On Ubuntu and Debian, a bare `pip install` fails with `externally-managed-environment` (PEP 668).

## Use as memory for your coding agent

<!-- mcp-name: io.github.hydra-db/selfgraph-memory -->

Install the command with [uv](https://docs.astral.sh/uv/) or [pipx](https://pipx.pypa.io/), which give it its own environment and put `selfgraph` on your `PATH`, so the agent can start the server:

```bash
uv tool install "selfgraph[mcp]"   # or: pipx install "selfgraph[mcp]"
selfgraph install                  # or name agents: selfgraph install claude cursor codex
```

The graph lives in a local HydraDB node per project, which SelfGraph starts with HydraDB's `graph-node` or Docker (without either, install picks embedded SQLite). Upgrading from 0.3? See [Upgrading from 0.3](#upgrading-from-03).

When it ends with `Restart or reload the agent to pick up the change.`, restart the agent. Install adds the MCP server and a short block that tells the agent when to recall and what to save. See [MCP quick setup](https://github.com/hydra-db/selfgraph/blob/main/docs/mcp.md#quick-setup).

To see what the agent saves, run [`selfgraph studio`](https://github.com/hydra-db/selfgraph/blob/main/docs/studio.md) in the project folder. It opens the graph in a local web app.

## Upgrading from 0.3

SelfGraph 0.3 kept every project's graph in one Kuzu file, `~/.selfgraph/default.kuzu`. Now each project has its own HydraDB node, and a project refuses to open with `store_migration_required` until you copy the graph into it. In each project where your agent uses SelfGraph, run:

```bash
uv tool install "selfgraph[mcp,kuzu]" --force   # or: pipx install --force "selfgraph[mcp,kuzu]"
cd path/to/your/project
selfgraph migrate                               # copy the 0.3 graph into this project's node
selfgraph install claude                        # name the agents you set up before
```

Then restart the agent. In a virtual environment, use `pip install -U "selfgraph[mcp,kuzu]"` for the first line. The `kuzu` extra is needed only to read the old file. `selfgraph install` again is needed because the agent's MCP entry from 0.3 does not start this release's node.

`selfgraph migrate` copies all of `~/.selfgraph/default.kuzu`, every namespace, into the project where you run it. Each project you migrate gets its own copy. To start a project empty instead, run `selfgraph --store hydradb init` there once. Keep `~/.selfgraph/default.kuzu` until every project is migrated. [Switching from Kuzu or SQLite](https://github.com/hydra-db/selfgraph/blob/main/docs/backends.md#switching-from-kuzu-or-sqlite) has the details.

## Why SelfGraph

- **Text in, graph out.** Extract entities and relations with any LLM, or without one.
- **Any graph database.** Neo4j, Memgraph, FalkorDB, HydraDB, or embedded SQLite or Kuzu, behind one API.
- **Facts that change.** Every change is versioned, newer facts retire older ones, and you can read the graph as of any past time, or as it was known then.
- **An ontology, not just a graph.** Types, synonyms, and definitions ground a question, so the answerability check knows a firm is a `Company`.
- **Light by default, powerful on request.** One `level` option moves every capability from free and deterministic to LLM-backed.
- **Knows when it has no answer.** An LLM-free answerability check, readiness lint, and certified facts tell an agent what the graph holds.
- **No vector store.** Retrieval walks the graph from keyword matches and returns the source passages. Embeddings are optional.
- **Code too.** `graph.code.index` puts a codebase in the graph: files, declarations, imports, and the calls it can resolve, each cited by file and line.
- **SDK, CLI, and MCP server** over the same graph, in Python and TypeScript.

## Install

Make a virtual environment first, then install the SDK into it:

```bash
uv venv && . .venv/bin/activate    # on Windows: .venv\Scripts\activate
uv pip install selfgraph           # HydraDB (the default), embedded SQLite, Neo4j, and Memgraph
uv pip install "selfgraph[llm]"    # plus LLM extraction
```

Without uv, run `python3 -m venv .venv`, activate it, and use `pip install` in place of `uv pip install`. On Debian and Ubuntu, `python3 -m venv` needs the `python3-venv` package first.

Every extra, `all` included, is listed in [install](https://github.com/hydra-db/selfgraph/blob/main/docs/install.md). For TypeScript, see [typescript/README.md](https://github.com/hydra-db/selfgraph/blob/main/typescript/README.md).

## Quickstart

Start with `SelfGraph` (or `SyncSelfGraph`) and a store such as `SQLiteStore`, `HydraDBStore`,
or `Neo4jStore`. Use `Schema` when you want to define entity and relation types, and
`Extraction` when you want to construct structured facts as a model. Resource methods
return typed results. Import the other models, protocols, and helpers directly when you need them.

No server and no LLM, with `uv pip install selfgraph` (or `pip install selfgraph`):

```python
import asyncio

from selfgraph import SelfGraph, SQLiteStore


async def main() -> None:
    async with SelfGraph(store=SQLiteStore("graph.sqlite")) as graph:
        await graph.insert.facts(
            {
                "entities": [
                    {"type": "Person", "name": "Jane Doe"},
                    {"type": "Company", "name": "Acme"},
                ],
                "relations": [
                    {"from_entity": "person:jane-doe", "type": "WORKS_AT", "to_entity": "company:acme"},
                ],
            }
        )
        result = await graph.retrieve("who works at Acme")
        print(result.context)


asyncio.run(main())
```

These entities derive the ids `person:jane-doe` and `company:acme` from their
`type` and `name`. See [Ids](https://github.com/hydra-db/selfgraph/blob/main/docs/resources.md#ids) for the id contract and explicit ids.

Shorter snippets after the quickstart assume `graph`, an open `SelfGraph` as in the quickstart, and an async context such as `python -m asyncio`, so top-level `await` works. Every other name is imported or defined in the snippet or in an earlier one on the same page.

With an LLM and a server:

```python
from selfgraph import LLMConfig, Neo4jStore, SelfGraph

async with SelfGraph(
    store=Neo4jStore("bolt://localhost:7687", auth=("neo4j", "password")),
    llm=LLMConfig(provider="anthropic", model="claude-sonnet-5-5"),
) as graph:
    await graph.insert.text("Soham prefers HydraDB. The team picked it for temporal history.")
    result = await graph.retrieve("which database and why")
    print(result.context)
```

`SyncSelfGraph` has the same API without `await`. Without an LLM, `insert.text` falls back to spaCy or a simple regex pass; see [inserting](https://github.com/hydra-db/selfgraph/blob/main/docs/inserting.md).

## Levels

Every capability is a ladder of tiers, and `level` sets them all. The default, `balanced`, is the strongest tier that is free and deterministic.

| Capability | `light` | `balanced` (default) | `max` |
|------------|---------|----------------------|-------|
| Extraction | regex | spaCy, else regex | LLM |
| Entity resolution | `exact` | `default` | `llm` |
| Contradictions | warn on schema limits | warn on schema limits | LLM-judged, no schema needed |
| Retrieval seeds | BM25 | BM25 plus schema synonyms | plus embeddings, with your embedder |
| Traversal | BFS | BFS | PageRank |

```python
from selfgraph import LLMConfig, SelfGraph, SQLiteStore

store = SQLiteStore("graph.sqlite")
llm = LLMConfig(provider="anthropic", model="claude-sonnet-5-5")
graph = SelfGraph(store=store, llm=llm, level="max")  # everything on
graph = SelfGraph(store=store, llm=llm, contradiction="llm")  # one capability
graph = SelfGraph(store=store, llm=llm, level="max", max_tier="balanced")  # cap: no LLM calls
print(graph.tiers)
```

- Passing `llm=` turns on LLM extraction only. Every other LLM tier is opt-in.
- A higher tier runs the lower ones first and sends only the undecided cases up, so cost follows the hard cases.
- Every tier writes the same ids and encoding. Changing a tier needs no migration.
- Each result reports the tiers that produced it in `result.tiers`.

See [tiers](https://github.com/hydra-db/selfgraph/blob/main/docs/tiers.md).

## Facts that change

A newer fact can retire an older one. Set `from.max_count: 1` on `WORKS_AT` in the schema
to keep one employer per person with `supersede`. This runs with `pip install selfgraph`:

```python
import asyncio

from selfgraph import SelfGraph, SQLiteStore

schema = {
    "relations": [
        {"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}, "to": {"types": ["Company"]}},
    ],
}


async def main() -> None:
    async with SelfGraph(store=SQLiteStore(":memory:"), schema=schema, contradiction="supersede") as graph:
        await graph.entities.create("Ann", "Person")
        await graph.entities.create("Acme", "Company")
        await graph.entities.create("Globex", "Company")
        await graph.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2020-01-01")
        await graph.relations.create("person:ann", "WORKS_AT", "company:globex", event_time="2022-01-01")

        now = await graph.retrieve("where does Ann work")
        then = await graph.retrieve("where does Ann work", as_of="2021-06-01")
        print(now.subgraph.relations[0].to_entity)  # company:globex
        print(then.subgraph.relations[0].to_entity)  # company:acme


asyncio.run(main())
```

The retired relation keeps its history and records what replaced it. The [supersede lesson](https://github.com/hydra-db/selfgraph/blob/main/docs/tutorial/index.md#supersede-an-older-fact) has the same example in TypeScript. See [contradictions](https://github.com/hydra-db/selfgraph/blob/main/docs/schema.md#contradictions). `graph.diff(since, until)` lists what the graph stored between two known times: relations added, revised, retired, and certified, preference versions, decision writes, merges and unmerges, and source versions ([changes between known times](https://github.com/hydra-db/selfgraph/blob/main/docs/retrieval.md#changes-between-known-times)).

## Ontology

A schema can carry synonyms, certified definitions, and where each term's data lives. `check_answerable` then grounds a question in those terms before an agent answers:

```python
schema = {
    "entities": [
        {
            "name": "Company",
            "synonyms": ["employer", "firm"],
            "definitions": [{"name": "headcount", "expression": "count(Person)", "synonyms": ["staff size"]}],
        }
    ]
}
graph = SelfGraph(store=store, schema=schema)
await graph.insert.facts({"entities": [{"name": "Acme", "type": "Company"}]})

report = await graph.check_answerable("What is the staff size of the firm Acme by ad spend?")
report.missing  # ["ad", "spend"]
await graph.retrieve("which employers")  # seeds Company entities through the synonym
```

`Schema.from_tables` drafts a schema from table and column metadata, with no database connection. See [ontology](https://github.com/hydra-db/selfgraph/blob/main/docs/ontology.md).

## Backends

HydraDB requires version 0.6.0 or later. See [Run HydraDB locally](https://github.com/hydra-db/selfgraph/blob/main/docs/quickstart.md#run-hydradb-locally).

```python
from selfgraph import CypherStore, FalkorDBStore, HydraDBStore, KuzuStore, Neo4jStore, SQLiteStore

Neo4jStore("bolt://localhost:7687", auth=("neo4j", "password"))
CypherStore("bolt://localhost:7687", auth=("user", "password"))  # Memgraph and other Bolt engines
FalkorDBStore(host="localhost", port=6379)  # needs the falkordb extra
SQLiteStore("graph.sqlite")  # embedded, needs no extra
KuzuStore("graph.kuzu")  # embedded, needs the kuzu extra
HydraDBStore("bolt://127.0.0.1:7687", auth=("neo4j", "<token>"))
```

See [backends](https://github.com/hydra-db/selfgraph/blob/main/docs/backends.md) to configure from settings or add your own store.

## CLI and MCP

```bash
export SELFGRAPH_AUTH=neo4j:password
selfgraph --store neo4j --uri bolt://localhost:7687 insert text "Jane runs Acme." --source-id notes
selfgraph --store neo4j --uri bolt://localhost:7687 retrieve "who runs Acme" --context-only
```

`selfgraph mcp` serves the same API as MCP tools. Stdio clients do not pass your shell environment, so set the connection in `env`:

```json
{
  "mcpServers": {
    "selfgraph": {
      "command": "selfgraph",
      "args": ["mcp"],
      "env": {
        "SELFGRAPH_STORE": "neo4j",
        "SELFGRAPH_URI": "bolt://localhost:7687",
        "SELFGRAPH_AUTH": "neo4j:password"
      }
    }
  }
}
```

## Documentation

Start with the [documentation index](https://github.com/hydra-db/selfgraph/blob/main/docs/index.md) for concepts, the hands-on tutorial, and API reference for both SDKs.

## Telemetry

SelfGraph sends anonymous usage counts (operation names, timings, error codes) to HydraDB, never graph data, queries or text. Turn it off with `SELFGRAPH_TELEMETRY=false` or `DO_NOT_TRACK=1`. See [usage telemetry](https://github.com/hydra-db/selfgraph/blob/main/docs/telemetry.md) for the exact payload.

## Contributing

Contributions start with an approved issue; see [CONTRIBUTING.md](https://github.com/hydra-db/selfgraph/blob/main/CONTRIBUTING.md). Join us on [Discord](https://discord.gg/HcBKJHXmnu).

## License

Apache-2.0.
