# Install

SelfGraph needs Python 3.10 or newer. The core gives you the library and the
`selfgraph` command, and depends only on `pydantic` and the `neo4j` Bolt driver.

```bash
pip install selfgraph
```

To install the command in its own environment, use `uv tool` or `pipx`. Neither
installs extras unless you name them:

```bash
uv tool install "selfgraph[llm,mcp]"
pipx install "selfgraph[llm,mcp]"
```

To add the MCP server to an agent such as Claude Code or Cursor, run
`selfgraph install` ([quick setup](mcp.md#quick-setup)).

## Extras

| Extra | Adds | Needed for |
|-------|------|------------|
| `llm` | Text extraction through any litellm provider. | `insert text` with `--llm-*`, `--resolver llm`. |
| `ner` | LLM-free extraction with spaCy. | spaCy entity types without an LLM. |
| `tokenizer` | Token-aware chunking and budgets through tiktoken. | Exact token counts. Without it, counts are estimated. |
| `falkordb` | The FalkorDB backend. | `--store falkordb`. |
| `kuzu` | The embedded Kuzu backend. | `--store kuzu`, and `selfgraph migrate` from a Kuzu graph. The default SQLite store needs no extra. |
| `mcp` | The MCP server. | `selfgraph mcp`. |
| `code` | Source code parsing with tree-sitter grammars at pinned versions. | `graph.code.index` ([Code](code.md)). |
| `otel` | The OpenTelemetry API. | Spans for inserts, retrieval, and LLM calls ([Tracing](tracing.md)). |
| `all` | Everything above. | All of the above. |

```bash
pip install "selfgraph[kuzu]"          # embedded backend, no server
pip install "selfgraph[kuzu,ner]"      # LLM-free extraction on an embedded graph
```

The `ner` extra installs spaCy but no model. Without a model, extraction falls
back to the regex pass. Install one:

```bash
python -m spacy download en_core_web_sm
```

For a HydraDB entry, set `SELFGRAPH_AUTH` in the environment of the process
that launches the MCP server. If you keep the token in a private file, export
it with `export SELFGRAPH_AUTH="$(cat ./path/to/token-file)"` before starting
that process. See [Run HydraDB locally](quickstart.md#run-hydradb-locally).

For TypeScript, run `npm install @hydradb/selfgraph`. See
[TypeScript](typescript.md#install) for its optional packages.


## Enable extraction after setup

`selfgraph install` merges new settings into the existing server environment.
Rerunning it with only LLM flags preserves the store, URI, namespace, and unrelated settings.
`--dry-run` prints a unified diff and writes nothing. Credential values in the diff are masked.

After an initial install, enable extraction with one command in either CLI:

```bash
selfgraph llm enable provider/model --api-key-env MY_KEY
```

This installs the optional extraction packages, merges LLM settings into existing entries,
and prints the diff. Set `MY_KEY` in the environment inherited by the agent, then restart it.
The project config stores the variable name, never its value. Pass agent names after the
model to select entries, or `--global` to update existing user entries. `--dry-run` also
skips package installation. Package installation uses the active interpreter or the
server's package environment. Rerunning install preserves the capability launch arguments.

For a manual install, `--llm-api-key-env MY_KEY` writes
`SELFGRAPH_LLM_API_KEY_ENV=MY_KEY` to the entry. At startup, the runtime reads the named
variable for the key; this reference takes precedence over `--llm-api-key`.
Raw credentials in project flags raise `credential_in_project` with a specific hint.
A credential is `--auth`, `--llm-api-key`, a user or password in a URI, or a URI query or
fragment parameter that has a value and a name that contains `key`, `token`, `secret`,
`passw`, `pwd`, `auth`, `credential`, or `signature`, or is `sig`. The check ignores case,
`-`, `_`, and percent encoding in the name. For example, `?api_key=...` is refused and
`?api-version=2024-01-01` is not.
