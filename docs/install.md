# Install

SelfGraph needs Python 3.10 or newer. The core gives you the library and the
`selfgraph` command, and depends only on `pydantic` and the `neo4j` Bolt driver.

```bash
pip install selfgraph
```

To install the command in its own environment, use `uv tool` or `pipx`. Neither
installs extras unless you name them:

```bash
uv tool install "selfgraph[llm,mcp,kuzu]"
pipx install "selfgraph[llm,mcp,kuzu]"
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
| `kuzu` | The embedded Kuzu backend. | `--store kuzu`, and the default store. |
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
