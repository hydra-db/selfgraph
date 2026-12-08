# Usage telemetry

Usage telemetry is off by default. Installing, importing or using SelfGraph
does not send usage reports unless you explicitly enable it. Setting a receiver
URL alone does not enable reporting. OpenTelemetry tracing is configured
separately; its span attributes are never copied into usage reports.

The hosted receiver URL is still a placeholder:
`https://selfgraph-telemetry.invalid/v1/usage`. It is not a working destination.
Until a receiver is available, leave reporting off or supply your own receiver.
Enabling telemetry without a real URL raises `invalid_argument` on
`telemetry_url`. Placeholder URLs are rejected before any request is made.

## Enable or disable

After reviewing the payload below, configure both settings:

```python
graph = SelfGraph(store, telemetry=True, telemetry_url=receiver_url)
```

```typescript
const graph = new SelfGraph(store, {
  telemetry: true,
  telemetry_url: receiverUrl,
});
```

`SyncSelfGraph` accepts the same Python options. `connect` and `from_env`
accept them too. CLI flags are `--telemetry true` and `--telemetry-url URL`.
The CLI and MCP also read `SELFGRAPH_TELEMETRY=true` and
`SELFGRAPH_TELEMETRY_URL`. In an agent's MCP configuration, put these in the
server entry's `env`; no per-tool argument enables reporting.

To disable it, close the graph and create the next one with `telemetry=False`
(`false` in TypeScript), or set `SELFGRAPH_TELEMETRY=false` and restart the
CLI or MCP process. An explicit false setting overrides environment opt-in.
Closing an enabled graph can send its pending counts; the new disabled graph
starts no telemetry worker, creates no telemetry ID and sends nothing.

## Payload

The version-1 JSON body has exactly these fields:

| Field | Contents |
| --- | --- |
| `schema_version` | `1` |
| `sdk` | `python` or `typescript` |
| `version` | SelfGraph package version |
| `os` | `linux`, `darwin`, `win32` or `other` |
| `arch` | `x64`, `arm64` or `other` |
| `operations` | Counts in four duration buckets per operation: at most 10 ms, over 10 through 100 ms, over 100 through 1000 ms, over 1000 ms |
| `errors` | Failure counts by built-in error code, or `internal_error` for other exceptions |

Only `retrieve`, `search`, `neighbors`, `find_path`, `insert.text`,
`insert.facts`, `insert.sync` and `code.index` are counted. Nested calls count
separately. Direct resource CRUD, raw Cypher, model names, tiers and result
contents are not collected. Counts cover completed calls since the previous
batch, including failed calls. There is no install ID, run ID or persistent
telemetry state.

Reports contain no source text, prompts, queries, parameters, names, properties,
graph scopes, file paths, credentials or exception messages. The HTTP receiver
can see the sender's network address, as with any HTTP request. Tests use only
local receivers and check private input and error sentinels against the payload.

## Delivery

The first counted call starts a background worker. It sends at most one batch
per minute and skips empty batches. Graph operations never wait for delivery.
Each batch gets at most two attempts of 400 ms each. Only network errors,
HTTP 429 and HTTP 5xx are retried. Redirects are never followed. Failed batches
are dropped, and a failed delivery does not change a graph operation's result.
Only fixed operation names and built-in error codes can become counter keys.

`close` stops collection and flushes pending counts. Python allows at most one
second for that final send. TypeScript waits for any active batch and one final
batch, each bounded by the attempt budget. Reports are best effort; crashes or
failed delivery can lose counts. Call `close` to flush short-lived programs.
The receiver must accept JSON POSTs and return a 2xx status. Production URLs
must use HTTPS without credentials, query parameters or fragments. Plain HTTP
is accepted only for `localhost`, `127.0.0.1` and `::1` during local testing.
