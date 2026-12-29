# Usage telemetry

SelfGraph sends anonymous usage counts to HydraDB so we can see which
operations people run, how long they take and which errors they hit. It is on
by default and easy to turn off. Reports never contain graph data, queries,
text, names, paths, URLs, model names, keys or exception messages.
OpenTelemetry tracing is configured separately; its span attributes are never
copied into usage reports.

Reports go to `https://telemetry.hydradb.com/v1/selfgraph-usage` unless
`telemetry_url` names another receiver.

The first time a process reports, SelfGraph prints this notice once to stderr
and records that it was shown:

```text
SelfGraph sends anonymous usage counts to HydraDB: which operations run, how long they take, and error codes, never graph data, queries or text. Turn it off with SELFGRAPH_TELEMETRY=false or DO_NOT_TRACK=1. Details: https://github.com/hydra-db/selfgraph/blob/main/docs/telemetry.md
```

## Turn it off

Any one of these disables reporting:

- `DO_NOT_TRACK=1` (any value except empty, `0`, `false`, `no` or `off`). It
  wins over every other setting, including an explicit `telemetry=True`.
- `SELFGRAPH_TELEMETRY=false`. Only `1`, `true`, `yes` and `on` keep it on.
- `telemetry=False` in code:

```python
from selfgraph import SelfGraph, SQLiteStore

graph = SelfGraph(SQLiteStore("graph.sqlite"), telemetry=False)
```

```typescript
import { SelfGraph, SQLiteStore } from "@hydradb/selfgraph";

const graph = new SelfGraph(new SQLiteStore("graph.sqlite"), { telemetry: false });
```

- `--telemetry false` on the CLI.

`SyncSelfGraph`, `connect` and `from_env` accept the same options. The CLI and
MCP server read `SELFGRAPH_TELEMETRY`, `SELFGRAPH_TELEMETRY_URL` and
`DO_NOT_TRACK`; for an agent's MCP server, put them in the server entry's
`env`. A disabled graph starts no worker, creates no install ID, prints no
notice and sends nothing.

## Payload

Schema version 2. Every report has exactly these fields, in this order:

| Field | Type | Contents |
| --- | --- | --- |
| `schema_version` | int | `2` |
| `report_id` | string | 32 random hex digits, new for every report |
| `install_id` | string | 32 random hex digits kept in `~/.selfgraph/telemetry.json`; random per process if that file can't be written |
| `run_id` | string | 32 random hex digits, new for every process |
| `reason` | string | `interval` or `shutdown` |
| `sent_at_unix_ms` | int | When the report was built |
| `period_start_unix_ms` | int | Start of the counting period |
| `process_started_unix_ms` | int | When SelfGraph was loaded |
| `sdk` | string | `python` or `typescript` |
| `version` | string | SelfGraph package version |
| `os` | string | `linux`, `darwin`, `win32` or `other` |
| `arch` | string | `x64`, `arm64` or `other` |
| `runtime` | string | Python or Node major.minor, such as `3.12` or `22.13` |
| `entrypoint` | string | `api`, `cli` or `mcp` |
| `ci` | bool | `CI` is set to a yes value |
| `store` | string | `sqlite`, `kuzu`, `ladybug`, `neo4j`, `cypher`, `falkordb`, `hydradb`, `hydradb_local`, `pg_hydradb` or `other` |
| `llm_provider` | string | A built-in provider name, `none` or `other` |
| `has_schema` | bool | The graph has a schema |
| `entity_types` | int | Number of entity types in the schema |
| `relation_types` | int | Number of relation types in the schema |
| `namespaces` | int | Distinct namespaces used this period (only the count) |
| `operations` | object | Operation name to four duration buckets: under 10 ms, 10 to 100 ms, 100 ms to 1 s, 1 s or more |
| `results` | object | Operation name to four result-size buckets: 0, 1 to 9, 10 to 99, 100 or more |
| `errors` | object | Operation name to `{error_code: count}`; built-in codes only, anything else is `internal_error`; at most 64 codes |
| `mcp_tools` | object | MCP tool name to call count; at most 128 names |
| `llm` | object | LLM task (`extraction`, `resolution`, `contradiction`) to `[calls, failures]` |
| `first_success_after_start_ms` | int or null | Time from load to the first successful operation |
| `first_failure_after_start_ms` | int or null | Time from load to the first failed operation |

Only the outermost call is counted, so `retrieve` calling `search` counts once,
and LLM calls are counted against the operation that made them. Counted
operations are the graph methods (`retrieve`, `search`, `neighbors`,
`find_path`, `query`, `run_cypher`, `diff`, `readiness`, `namespaces`, exports,
imports and the rest), `insert.*`, `code.*` and every method of `entities`,
`relations`, `preferences`, `decisions`, `sources` and `maintenance`. Result
sizes are recorded for reads that return a list. The full set of names is
`OPERATIONS` in `selfgraph/_telemetry.py` and `src/internal/telemetry.ts`, and
the conformance tests keep the two identical.

Example report from a short Python script:

```json
{
  "schema_version": 2,
  "report_id": "f311dae9dc78a6191cb37b27ae6678b0",
  "install_id": "972324e1088fffd707c6a8aac2fcdc81",
  "run_id": "80b487be2126670836ec5876cf834c45",
  "reason": "shutdown",
  "sent_at_unix_ms": 1797400169457,
  "period_start_unix_ms": 1797400167461,
  "process_started_unix_ms": 1797400166859,
  "sdk": "python",
  "version": "0.4.0",
  "os": "linux",
  "arch": "x64",
  "runtime": "3.12",
  "entrypoint": "api",
  "ci": false,
  "store": "sqlite",
  "llm_provider": "none",
  "has_schema": false,
  "entity_types": 0,
  "relation_types": 0,
  "namespaces": 1,
  "operations": {
    "insert.text": [0, 0, 0, 1],
    "search": [1, 0, 0, 0],
    "retrieve": [0, 1, 0, 0],
    "entities.list": [1, 0, 0, 0],
    "run_cypher": [1, 0, 0, 0]
  },
  "results": {
    "search": [0, 1, 0, 0],
    "retrieve": [0, 1, 0, 0],
    "entities.list": [0, 1, 0, 0]
  },
  "errors": {"run_cypher": {"unsupported_read": 1}},
  "mcp_tools": {},
  "llm": {},
  "first_success_after_start_ms": 2565,
  "first_failure_after_start_ms": 2597
}
```

The receiver can see the sender's network address, as with any HTTP request.
Tests use only local receivers and check private input and error sentinels
against the payload.

## Delivery

The first counted call starts a background worker. It sends at most one report
per minute and skips empty periods. Graph operations never wait for delivery.
Each report gets at most two attempts of 3 s each. Only network errors,
HTTP 429 and HTTP 5xx are retried. Redirects are never followed. Failed reports
are dropped, and a failed delivery does not change a graph operation's result.

`close` stops collection and hands the final `shutdown` report to a detached
child process (Python or Node, the same runtime), so it does not wait on the
network. If the child cannot start, `close` sends the report itself and waits
at most three seconds. Reports are best effort; crashes or failed delivery can
lose counts.

A custom receiver must accept JSON POSTs and return a 2xx status. Its URL must
use HTTPS without credentials, query parameters or fragments. Plain HTTP is
accepted only for `localhost`, `127.0.0.1` and `::1` during local testing.
