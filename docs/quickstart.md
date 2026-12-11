# Quickstart

Build a graph, read an entity back, iterate a type, and retrieve context. This
uses the embedded Kuzu backend, so there is no server to start and no LLM to
configure.

```bash
pip install "selfgraph[kuzu]"
```

```python
import asyncio

from selfgraph import KuzuStore, SelfGraph


async def main() -> None:
    async with SelfGraph(store=KuzuStore("graph.kuzu")) as graph:
        await graph.insert.facts({
            "entities": [
                {"type": "Person", "name": "Jane Doe"},
                {"type": "Company", "name": "Acme"},
            ],
            "relations": [
                {"from_entity": "person:jane-doe", "type": "WORKS_AT", "to_entity": "company:acme"},
            ],
        })

        jane = await graph.entities.get("person:jane-doe")
        print(jane.name, jane.type)

        async for company in graph.entities.iterate(type="Company"):
            print(company.name)

        result = await graph.retrieve("who works at Acme")
        print(result.context)


asyncio.run(main())
```

These entities derive the ids `person:jane-doe` and `company:acme` from their
`type` and `name`. See [Ids](resources.md#ids) for the id contract and explicit ids.

## The graph object

`SelfGraph(store=...)` takes a [backend](backends.md).

- `async with` initializes the store on entry and closes it on exit.
- Without `async with`, the store initializes on first use. Call
  `await graph.close()` yourself.
- `namespace=` (default `default`) keeps several graphs in one store.
  `await graph.namespaces()` lists the ones that hold data, with entity and
  relation counts.

`SyncSelfGraph` has the same API without `await`:

```python
from selfgraph import KuzuStore, SyncSelfGraph

with SyncSelfGraph(store=KuzuStore(":memory:")) as graph:
    graph.entities.create("Acme", "Company")
```

To build the store and LLM config from settings or environment variables, use
`SelfGraph.connect(store=..., uri=..., auth=...)` or `SelfGraph.from_env()`. See
[From settings](backends.md#from-settings).

Continue with [time-aware reads, superseding facts, and entity resolution](tutorial/index.md).

## Run HydraDB locally

With no store and no URI, SelfGraph already uses a local HydraDB node per
project, and with `SELFGRAPH_START_LOCAL=1` starts it with `graph-node` from
`PATH` or with Docker ([the local HydraDB node](backends.md#the-local-hydradb-node)). Run one yourself
when you want a node shared by several projects or a build from source.

Use HydraDB 0.5.0 or newer. Follow [Run a local node](https://github.com/hydra-db/hydradb/blob/v0.5.0/README.md#run-a-local-node)
in the HydraDB repository to configure local storage and the token file, then
start `cargo run --locked --features server-runtime --bin graph-node`.
The example listens on Bolt at `127.0.0.1:7687`.

In a second shell in the HydraDB checkout, export the token and connection settings.

```bash
export SELFGRAPH_STORE=hydradb
export SELFGRAPH_URI=bolt://127.0.0.1:7687
export SELFGRAPH_AUTH="$(cat .hydradb/auth-token)"
```

Install the Python SDK with `pip install selfgraph`. Save the snippet as
`connect.py` and run `python connect.py`.

```python
import asyncio

from selfgraph import SelfGraph


async def main() -> None:
    async with SelfGraph.from_env():
        print("Connected to HydraDB")


asyncio.run(main())
```

Install the TypeScript SDK with `npm install @hydradb/selfgraph`. Save the
snippet as `connect.mjs` and run `node connect.mjs`.

```javascript
import { SelfGraph } from "@hydradb/selfgraph";

const graph = SelfGraph.fromEnv();
try {
  await graph.initialize();
  console.log("Connected to HydraDB");
} finally {
  await graph.close();
}
```
