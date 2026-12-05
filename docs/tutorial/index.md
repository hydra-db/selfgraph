# Tutorial

Use the [Python quickstart](../quickstart.md) or
[TypeScript quickstart](../../typescript/README.md#quickstart) to build and
query your first graph.
These chapters use structured facts and an embedded Kuzu store. Each file
builds a fresh graph in memory and runs without a server or an LLM.

Run the examples from the repository root. For Python, install the checkout
with `pip install -e ".[kuzu]"`. For TypeScript, run `npm ci` and
`npm run build` in `typescript/` first.

## Read facts at a point in time

Ann's role at Acme was recorded as Developer. A later write corrects it to
Engineer, effective on the same date. Ask for June 2025 with `as_of` to see
Engineer. Add the first version's recording time as `known_at` to replay the
answer before the correction and see Developer.

[Time-aware retrieval reference](../retrieval.md#as-of-a-point-in-time)

- [Python file](../../examples/read_at_time.py) · `python examples/read_at_time.py`
- [TypeScript example](../../typescript/examples/read-at-time.mjs) · `node typescript/examples/read-at-time.mjs`

## Supersede an older fact

Declare `from.max_count: 1` for `WORKS_AT` in the schema and enable
`supersede`. Write Acme as Ann's first employer and then Globex as her new
employer. The current read shows Globex. A read from before the change still
shows Acme.

[Contradictions reference](../schema.md#contradictions)

- [Python file](../../examples/supersede_fact.py) · `python examples/supersede_fact.py`
- [TypeScript example](../../typescript/examples/supersede-fact.mjs) · `node typescript/examples/supersede-fact.mjs`

## Resolve duplicate entities

Store Ann Lee with the alias Annie, then insert Annie as a new mention of
the same type. Omit the incoming id so the resolver can merge the mention.
Inspect the merge record to see how the alias matched the stored entity.

[Entity resolution reference](../resolution.md)

- [Python file](../../examples/resolve_entities.py) · `python examples/resolve_entities.py`
- [TypeScript example](../../typescript/examples/resolve-entities.mjs) · `node typescript/examples/resolve-entities.mjs`
