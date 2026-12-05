## Maintenance (explicit, never automatic)

```python
await graph.maintenance.decay(half_life_days=30, dry_run=False)
plan = await graph.maintenance.prune(min_relevance=0.05)
await graph.maintenance.prune(older_than=cutoff, types=["Session"], dry_run=False)
await graph.maintenance.dedupe_relations(dry_run=False)
groups = await graph.maintenance.duplicate_entities(type="Company")
```

`decay` stores a `relevance` score in `[0, 1)` on entities and current relations without a new version;
retrieval uses it only to break seed ties. `prune` needs `min_relevance` or `older_than` and deletes through
the normal cascades. `dedupe_relations` merges parallel relations with the same endpoints and type into the
lowest id, moving decision steps to the survivor; it never deletes a decision. All three are dry runs unless
`dry_run=False` (CLI `--apply`). `duplicate_entities(type=None, threshold=0.92, limit=100)` is read only: it
groups stored entities the fuzzy default resolver would merge (shared external id, name or alias match, or a
similar name `distinct_names` keeps together, so `Project 12` and `Project 13` never pair), highest confidence
first; pass two ids of a group to `entities.merge`. Its similarity pass compares every same-type pair, so
`max_comparisons=N` fails it with `scan_too_large` past N pairs (MCP default 1,000,000); narrow with `type`.
CLI `selfgraph maintenance duplicate-entities`, MCP `maintenance_duplicate_entities`. `rename_type(old, new, dry_run=True)` gives every entity of type `old` the
type `new` and id `<new>:<name part>`, moving its relations (every version), preferences, decisions, evidence,
and merge records to the new id; a new id already stored is listed in `conflicts` and the apply raises
`ConflictError` before writing. `kind="relation"` renames a relation type instead, keeping every version and
deriving its ids again. CLI `selfgraph maintenance rename-type OLD NEW [--relation] --apply`, MCP
`maintenance_rename_type`. `migrate_attributes(type, action, from_key=None, to_key=None, key=None, value=None,
dry_run=True)` renames, drops, or defaults entity properties in the namespace. Rename clashes keep both keys
and report entity ids. Null counts as present. CLI `selfgraph maintenance migrate-attributes TYPE ACTION`
takes `--from-key`, `--to-key`, `--key`, `--value` (JSON or text), and `--apply`. MCP
`maintenance_migrate_attributes` is destructive, idempotent, and excluded in read-only mode. TypeScript uses
`migrateAttributes(type, action, options)`. See `docs/maintenance.md`.
