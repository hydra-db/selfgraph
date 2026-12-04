# Tutorial

Start with the [quickstart](../quickstart.md) if you have never inserted facts.
Run the commands below from the repository root. Each script uses a temporary
Kuzu database and runs without an LLM key or a server.

```bash
python -m pip install -e '.[kuzu]'
```

## 1. Read a fact as of a date

Write one employment relation with an explicit `event_time`. Query the same
person just before and after that date to see when the relation becomes visible.
Use `subgraph.relations` to read the answer as data.

[Open the time-aware reads example](../../examples/tutorial/time_aware_reads.py).

```bash
python examples/tutorial/time_aware_reads.py
```

## 2. Supersede an old employer

Declare a schema with at most one outgoing `WORKS_AT` relation per person.
Record a new employer under `contradiction="supersede"`. A read for June 2025
shows Globex, a read for June 2024 shows Acme, and a read for June 2025 limited
to what was known before the correction also shows Acme.

[Open the supersede example](../../examples/tutorial/supersede.py).

```bash
python examples/tutorial/supersede.py
```

## 3. Resolve two names for one company

Insert a company with an external ID, then insert a new name with the same
external ID. Leave the entity ID out of the second insert so the resolver can
match it. Check the merge record and the number of stored companies.

[Open the entity resolution example](../../examples/tutorial/resolve_entities.py).

```bash
python examples/tutorial/resolve_entities.py
```
