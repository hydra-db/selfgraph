# Examples

Runnable scripts. The SQLite examples need no server and no extra.

| Script | What it shows | Run |
|--------|---------------|-----|
| `quickstart.py` | `insert.facts`, iterate, retrieve. No LLM, no server. | `pip install selfgraph && python quickstart.py` |
| `extract_from_text.py` | Text to graph via spaCy NER, no LLM. | `pip install "selfgraph[ner]" && python -m spacy download en_core_web_sm && python extract_from_text.py` |
| `blocking_quickstart.py` | The same API without async, via `SyncSelfGraph`. | `pip install selfgraph && python blocking_quickstart.py` |
| `with_llm.py` | LLM extraction and retrieval against a Bolt backend. | `pip install "selfgraph[llm]" && python with_llm.py` |
| `read_at_time.py` | Reading a corrected fact with `as_of` and `known_at` ([tutorial](../docs/tutorial/index.md#read-facts-at-a-point-in-time)). | `pip install selfgraph && python read_at_time.py` |
| `supersede_fact.py` | A `max_count: 1` relation superseding the older one ([tutorial](../docs/tutorial/index.md#supersede-an-older-fact)). | `pip install selfgraph && python supersede_fact.py` |
| `resolve_entities.py` | An alias resolving a new mention to a stored entity ([tutorial](../docs/tutorial/index.md#resolve-duplicate-entities)). | `pip install selfgraph && python resolve_entities.py` |

## TypeScript

The TypeScript examples live in [`typescript/examples`](../typescript/examples).
Use Node 22.13 or newer. Run `npm ci` and `npm run build` in `typescript/`
first; `npm ci` takes about 1.6 GB of disk there, since it installs the build
and test tools and every store package the tests use. Then run each one from the
repository root, as the [tutorial](../docs/tutorial/index.md) does.

| Script | What it shows | Run |
|--------|---------------|-----|
| `quickstart.ts` | `insert.facts`, iterate, retrieve, with types. No LLM, no server. Node 22.18 or newer runs a `.ts` file directly. | `node typescript/examples/quickstart.ts` |
| `read-at-time.mjs` | The same as `read_at_time.py`. | `node typescript/examples/read-at-time.mjs` |
| `supersede-fact.mjs` | The same as `supersede_fact.py`. | `node typescript/examples/supersede-fact.mjs` |
| `resolve-entities.mjs` | The same as `resolve_entities.py`. | `node typescript/examples/resolve-entities.mjs` |
