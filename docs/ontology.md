# Ontology

A [schema](schema.md) can carry more than types. These fields turn it into an
ontology that grounds questions: business terms, where their data lives, and
reusable definitions. They are plain data. Nothing here calls an LLM.

## Terms

```python
schema = Schema(
    entities=[
        {
            "name": "Company",
            "description": "an organization that employs people",
            "synonyms": ["employer", "firm"],
            "certified": True,
            "mappings": [{"table": "crm.accounts"}],
            "definitions": [
                {"name": "headcount", "expression": "count(Person)", "synonyms": ["staff size"]},
            ],
        },
    ],
    relations=[{"type": "WORKS_AT", "synonyms": ["employed by"]}],
)
```

| Field | On | Meaning |
|-------|----|---------|
| `synonyms` | entity types, relation types, definitions | Other words a question may use for the term. |
| `certified` | entity types, relation types, definitions | `True` once a person has reviewed it. Default `False`. |
| `mappings` | entity types | Where the term's data lives: a `source`, or a `table` and `column`. |
| `definitions` | entity types | A named, reusable `expression`, such as a metric, with a `description`. |

**Synonyms and aliases differ.** An [alias](schema.md#defining-one) is rewritten
to the schema name on write, so it changes ids. A synonym only matches question
words. It never changes what is stored.

Definitions and mappings are stored and returned. SelfGraph does not execute an
expression or connect to a mapped table.

## Grounding a question

[`check_answerable`](trust.md#check_answerable) matches a question against these
terms before an agent answers:

```python
await graph.insert.facts({"entities": [{"name": "Acme", "type": "Company"}]})
report = await graph.check_answerable("What is the staff size of the firm Acme by ad spend?")
report.terms    # staff size -> headcount (definition), firm -> Company (type, certified), acme -> company:acme
report.missing  # ["ad", "spend"]
report.verdict  # "partial"
```

Types, definitions, and relation types match by name, alias, and synonym,
ignoring case and a plain plural ending, so `employers` matches `Company`
through the synonym `employer`. A multi-word form such as `staff size` is one
term. A match through a certified term is marked `certified`. A term counts
only when the graph holds something of it, here the company Acme; a term only
the schema names is `schema_only` and counts as missing.

Schema synonyms also widen [retrieval seeding](retrieval.md#seeding-tiers).

## A draft from table metadata

`Schema.from_tables` drafts a schema from relational metadata. It reads no rows
and connects to nothing: you pass the table and column descriptions.

```python
schema = Schema.from_tables(
    [
        {
            "name": "sales.invoice_lines",
            "columns": [
                {"name": "invoice_id", "type": "bigint", "references": "sales.invoices"},
                {"name": "extended_price", "type": "numeric", "nullable": False},
            ],
        },
        {"name": "sales.invoices", "columns": [{"name": "invoice_date", "type": "date"}]},
    ]
)
```

| Input | Becomes |
|-------|---------|
| A table | An entity type in singular PascalCase (`InvoiceLine`), with the table name as a synonym and a mapping to the table. |
| A column | A property with the nearest type, `required` when `nullable` is `False`. |
| A column with `references` | A relation type `HAS_<COLUMN>` to the referenced table's type, with `from.max_count` 1. The `id` word is dropped from the name. |

Nothing in a draft is certified. Review it, then set `certified` on what is
right. A `references` to a table not in the list raises `ValidationError`, as
does an unqualified name that matches more than one table.

## From a relational catalog to a reviewed ontology

Start with table and column metadata from a relational catalog or an existing
schema description. Save this list as `tables.json`. The foreign key is the
`references` table name; no credentials or row values are needed.

```json
[
  {
    "name": "sales.orders",
    "description": "Customer orders",
    "columns": [
      {"name": "amount", "type": "numeric", "nullable": false},
      {"name": "customer_id", "type": "bigint", "nullable": false, "references": "sales.customers"}
    ]
  },
  {
    "name": "sales.customers",
    "description": "People who place orders",
    "columns": [
      {"name": "name", "type": "text", "nullable": false}
    ]
  }
]
```

Draft with the CLI, which calls `Schema.from_tables` (`fromTables` in
TypeScript):

```bash
selfgraph schema from-tables tables.json > draft.json
```

Drafting reads no rows and opens no connection. It creates `Order` and
`Customer`, makes `amount` a required `float` property, and turns
`customer_id` into `HAS_CUSTOMER` from `Order` to `Customer`, with
`from.max_count` 1. The original table names remain in the mappings. Nothing
is certified yet.

Review the names, property types, required flags, relation direction, and
cardinality against the source metadata. In this example all of those are
right. Mark those reviewed types and the relation as certified, then save a
validated schema:

```python
import json
from pathlib import Path
from selfgraph import Schema

data = json.loads(Path("draft.json").read_text())
for entity in data["entities"]:
    entity["certified"] = True
for relation in data["relations"]:
    relation["certified"] = True
reviewed = Schema(**data)
Path("reviewed.json").write_text(reviewed.model_dump_json(indent=2, by_alias=True))
```

Certification records a person's review; it does not verify data or load the
mapped tables. To ground a question, the graph must also hold facts. The
following separate step uses your configured graph and an illustrative fact
supplied by a person: "Sample order, amount 125, belongs to Ada." It does not
fetch the relational source.

```python
import asyncio
from selfgraph import SelfGraph

async def ground_question():
    graph = SelfGraph.from_env(schema=reviewed, namespace="table_walkthrough")
    try:
        await graph.initialize()
        await graph.insert.facts({
            "entities": [
                {"name": "Sample order", "type": "Order", "properties": {"amount": 125.0}},
                {"name": "Ada", "type": "Customer", "properties": {"name": "Ada"}},
            ],
            "relations": [
                {"from_entity": "order:sample-order", "type": "HAS_CUSTOMER", "to_entity": "customer:ada"},
            ],
        })
        report = await graph.check_answerable(
            "Which customer has Sample order?", terms=["customer", "Sample order"]
        )
        print(report.verdict)
        print([(term.term, term.status, term.certified) for term in report.terms])
    finally:
        await graph.close()

asyncio.run(ground_question())
```

The verdict is `answerable`: `customer` matches the certified `Customer` type
with a stored instance, and `Sample order` matches the stored entity. This
checks coverage and connectivity, not the truth of the illustrative fact.
With only the draft and no facts, a declared type is `schema_only` and does
not count as an answer. The graph step opens the configured store; drafting
still reads no rows and opens no connection.

Finally export the reviewed schema as an ontology document:

```bash
selfgraph --schema reviewed.json schema export --to ossie > ontology.json
```

The [export mapping](schema.md#apache-ossie-export) describes which schema
fields the document preserves.
