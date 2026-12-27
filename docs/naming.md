# Naming glossary

Use these names in schema examples, facts, and extraction prompts. Each endpoint
field names what it contains. A schema endpoint constrains allowed types, a fact
endpoint contains an entity ID, and an extracted endpoint holds the entity name
that SelfGraph resolves to an ID.

| Concept | Fields |
|---------|--------|
| Schema entity type | `name` |
| Schema relation type | `type` |
| Schema relation endpoints | `from`, `to` |
| Allowed endpoint types | `types` |
| Entity type and name | `type`, `name` |
| Relation type and entity IDs | `from_entity`, `type`, `to_entity` |
| Extracted relation or decision step | `from_entity`, `type`, `to_entity` |

`RelationType.from_` is the Python attribute for the schema's `from` field.
Both SDKs accept `from_` in a schema dictionary for compatibility. Serialize
Python schemas with `model_dump(by_alias=True)` for the shared wire format.

## Aliases and synonyms

| Concept | Field | Meaning |
|---------|-------|---------|
| Type aliases | `aliases` | Alternate schema type names. Writes resolve them before deriving IDs. |
| Ontology synonyms | `synonyms` | Alternate terms used to match questions to the ontology. |
| Entity aliases | `aliases` | Alternate names for an individual entity. |

## Levels and tiers

A level picks a default tier per capability. A cost cap sets the highest allowed
tier per capability. See [the preset and ceiling tables](tiers.md).

| Concept | Names |
|---------|-------|
| Level | `light`, `balanced`, `max` |
| Extraction | `off`, `regex`, `spacy`, `llm` |
| Resolution | `exact`, `default`, `fuzzy`, `llm` |
| Contradictions | `off`, `warn`, `supersede`, `llm` |
| Retrieval seeds | `bm25`, `synonyms`, `embeddings` |
| Traversal | `bfs`, `dfs`, `ppr` |
| Reranking | `off`, `lexical`, `embeddings` |

The `balanced` level picks the `default` resolver. A `balanced` cost cap
allows the `fuzzy` resolver when requested.
