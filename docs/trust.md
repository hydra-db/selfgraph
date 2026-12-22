# Answering safely

An agent that answers from a graph needs to know when the graph has no answer.
`retrieve` always returns whatever its keywords reach, even when that is
unrelated to the question. The checks on this page tell an agent what the graph
holds before it answers. None of them calls an LLM.

| Check | Answers |
|-------|---------|
| [`readiness`](#readiness) | Is the store reachable, and does the namespace hold data? |
| [`check_answerable`](#check_answerable) | Does the graph hold what this question asks about? |
| [Hubs](#hubs) | Is a connection real, or does it run through an entity linked to everything? |
| [Certification](#certification) | Which facts did a person verify? |
| [Cypher notes](#cypher-notes) | Why did a raw query return nothing? |

The MCP server tells clients to use them in this order: `check_readiness`, then
`check_answerable`, then `retrieve`, and to say "not in the graph" on a
`not_answerable` verdict.

## readiness

```python
report = await graph.readiness()
```

| Field | Holds |
|-------|-------|
| `ready` | True when the store is reachable and the namespace has at least one entity. |
| `reachable`, `error` | Whether the store answered, and its error when it did not. An unreachable store is reported, not raised. A store that refuses to read every item (`unsupported_read`) is reported ready and reachable, with that error, no counts, and only the `missing_trgm_index` lint. |
| `store`, `namespace`, `has_schema` | The store class, the namespace, and whether a schema is set. |
| `counts` | Entities, current relations, current preferences, decisions, and sources that still have a version not replaced or removed, then `entity_types` and `relation_types`: each type with its count of entities and of current relations, in type order. A placeholder counts under its type. |
| `lint` | Each problem found, as `{code, count, sample}`, with up to five ids in id order (for `missing_trgm_index`, up to five statements, and for `similar_namespace`, up to five namespace names). |

| Lint code | Means |
|-----------|-------|
| `orphan_entity` | No current relation, preference, decision, or live merge record references the entity. A merge survivor is never listed, since deleting it would lose its [unmerge](resolution.md). |
| `unsupported_fact` | A current relation has no evidence record. |
| `stale_decision_step` | A decision has a step whose relation is no longer current. |
| `type_off_schema` | With a schema, an entity or relation type it does not declare. A placeholder is left out. |
| `missing_required_property` | With a schema, an entity or current relation lacks a required property. |
| `property_type_mismatch` | With a schema, a stored property value is not of its declared type. |
| `endpoint_type_violation` | With a schema, a current relation joins entity types the schema does not allow at that end. |
| `cardinality_violation` | With a schema, an entity has more current relations of a type than its `max_count`. The sample holds the entity. `min_count` is not checked. |
| `unresolved_placeholder` | A [placeholder](inserting.md#references-to-entities-not-yet-inserted) that no insert has filled in yet. |
| `missing_trgm_index` | A display column that a [Postgres store](backends.md#postgres-tables-read-only) finds names in has no pg_trgm index, so each name lookup scans its table. The sample holds the `CREATE INDEX` to run for each column, naming the table and the column. |
| `similar_namespace` | The namespace holds no entities, and the sample names the namespaces holding data whose names differ from it only by case or by `-`, `_`, `.`, and spaces, such as `Project-A` for `project_a`. |

The four schema codes use the names of the [insert warnings](errors.md#warning-codes) and check
what is already stored, so you can see what to clean up before you set
`schema_mode="strict"`. A placeholder is left out of them.

`readiness` reads every item in the namespace and writes nothing. Act on what it
finds with [prune](maintenance.md#prune) or the typed deletes.

## Which one do I want: check_answerable or search?

Use `graph.check_answerable` (`graph.checkAnswerable` in TypeScript) before
answering to check lexical term coverage and connectivity. It reports missing
terms and a verdict, not ranked hits or a guarantee that a claim is true. Use
[`graph.search`](retrieval.md#search) to find entities and passages ranked by
relevance. A high-scoring hit alone does not establish answerability.

## check_answerable

```python
report = await graph.check_answerable("where does Ann work")
report = await graph.check_answerable("...", terms=["Ann", "churn rate"], as_of="2025-06-01", depth=3)
```

The question is split into terms. Each run of words that spells a stored
multi-word name or alias, or a multi-word schema term such as `staff size`, is
one term, and every other word is its own term.
Stopwords and filler such as "where", "tell", and "me" are dropped, and so are the
possessive and contraction endings `'s`, `n't`, `'ll`, `'re`, `'ve`, `'d`, and `'m`, in the
question and in names and synonyms alike, so "Ann's" is the term `ann` and "Ann's Bakery"
is one term; "won't" and "can't" stay whole. Accents on Latin letters are dropped
after stopwords, so `jose` matches `José` and `thé` stays a term. A date word that
matches nothing is left out of `terms` and `missing`: a year from 1000 to 2999;
an English month or weekday name or an ordinal such as `3rd` next to a year;
and a month or weekday name next to an ordinal or a one or two digit number, or
the other way round. In both cases `of` or `the` may sit between them. So "in
2025", "in June 2024", "June of 2024", "on March 3rd, 2024" and "the 3rd of
March" are left out, while "Where does June work?" still reports `june`, "Sun in 2024" keeps
`sun`, and "Boeing 747", "Windows 95 and 98" and "Apollo 11 in 1969" keep their
numbers. Numeric dates written with `-` or `/` (such as `2024-03-03`), quarter
names such as `Q3`, and lists of days joined by "and" are not recognised as
dates. A word written without spaces in Chinese, Japanese, Thai, Lao, Khmer, or
Burmese is split at the stored names it holds, written with or without spaces,
and at question words such as `哪里`, `どこ`, and `ที่ไหน`; the rest between them
stays one term, with the particles `在是的了吗呢哪谁誰` trimmed from its ends, a lone
`几` or `何` dropped, a lone hiragana character dropped and, in a word that is not
all hiragana, its hiragana dropped.
A word is never cut before a combining mark, and Thai, Lao, Khmer, and Burmese
question words are dropped only at the end of a word, so `ผ้าไหม` (silk) and
`ဘာသာ` (language) stay whole. So "张伟在哪里工作？" is the terms `张伟` and `工作`,
and "田中太郎はどこで働いていますか？" is `田中太郎` and `働`. Such a term is covered by a
passage when the passage holds its character pairs, as search matches them. A
one-character term in these scripts, such as `働`, is covered by any pair that holds
it, except that a lone kanji in a passage with kana must stand alone between
non-kanji characters: `働` is covered by `働いています`, but `行` is not covered by
`銀行` (bank). In Chinese text, which has no kana to mark word ends, `住` is still
covered by `住址` (address). Korean words are compared by character pairs too, so
`회사에` is covered by a passage that says `회사에서`, but a one-syllable Korean term
needs that syllable as a word of its own, so `집` (house) is not covered by `집중`
(focus).
An agent can pass its own `terms` instead, and each one is checked. At most
1000 terms of at most 500 characters each are accepted, and `depth` runs from
1 to 4, as in `neighbors`.

Each term is matched, in order, against entity names and aliases, then entity
types, then [definitions](ontology.md#terms), then relation types, then property
and preference keys. The first kind with a match the graph holds covers the
term. Schema types, definitions, and relation types match by name, alias, and
[synonym](ontology.md#terms), so `firm` covers `Company`, but only when the
graph holds something of that term: an entity of the type or a subtype, an
entity of a definition's type, or a relation of the type. A term that only an
unpopulated schema term matches is `schema_only` and counts as missing, so a
schema alone never makes a question answerable. Matching is lexical. A name or
alias matches on whole words, ignoring a plain plural ending, so "Ann" does not
match "Joanne Smith". Types, definitions, relation types, and keys match with the
[retrieval seeding rules](retrieval.md#how-it-works): a word matches as a word,
ignoring a plain plural ending, or as a substring when it has three or more
letters. A type's alias or synonym matches only a term with exactly its words,
so the synonym `heart attack` covers "heart attacks" but not "heart" or "atta",
as [synonym seeding](retrieval.md#seeding-tiers) does. A relation type's synonym of
more than one word matches only when the question or the term holds all its words
side by side and in order, stopwords included, ignoring a plain plural ending: with
`used for` on `TREATS` and `used by` on `BOUGHT_BY`, "What is aspirin used for?"
matches only `TREATS`, and with `chief executive` on `LEADS`, "Who is the executive
of Ford?" does not match `LEADS`. When some term matches an entity, a relation type covers a term only
when a walk of at most `depth` hops from a matched entity crosses a relation of
that type, so "Where does Smith live?" stays `partial` when only Tim has a `LIVES_IN`.
When the namespace has a decision visible at the time of the query, the words
`decide`, `decided`, and `decision` also match the type `Decision`. For example,
in "What did we decide about billing?", the decision title "Use Postgres for
billing" covers `billing` and the record's type covers `decide`.

A term that no entity, type, definition, relation type, or key covers is then
looked for in the source passages `retrieve` can quote (the current version of
each source, or the one in effect at `as_of`). A passage covers the term when it
holds every word of it as a whole word, ignoring a plain plural ending, and every
number in it with `.` or `,` between digits whole (`$2.1 billion` is not covered by
`$1.2 billion`). A number's sign, currency mark, and percent mark count as they do
in [`check_citations`](retrieval.md#citing-the-context), so `-1.2 million`,
`$1.2 million`, and `5%` are not covered by `1.2 million` and `5`. The title,
summary, and rationale of each decision `retrieve` can show count as one such passage, with the
decision id as its match. A term split from the question keeps such a number as one
word too, so "Did Acme have 250,1 employees?" is not covered by "1,250 employees"
when `terms` is left out, and "Was revenue €1.2 million?" lists `€1.2` as missing
against `$1.2 million`. So after
inserting "Backups run nightly at 02:00 UTC." the question "When do backups
run?" is `answerable` with both terms covered by that passage. When some term
matches an entity, only a passage that names a matched entity in the words of
that term covers a term, so "Tim lives in Paris." leaves "Where does Smith
live?" `partial`. The terms that
passages cover connect only when one passage covers them all; when they are
spread over passages that share none, `connected` is false and the verdict is
`uncertain`, as for matched entities that do not connect.
A [placeholder](inserting.md#references-to-entities-not-yet-inserted)
never covers a term, since its name and type are read from its id, not given by a
source. A path through one still connects the entities it links.

| Verdict | When |
|---------|------|
| `answerable` | Every term is covered, and the entities matched by different terms connect within `depth` hops. |
| `partial` | Some terms are covered and some are not; `missing` lists them. |
| `uncertain` | Every term is covered, but matched entities do not connect, or connect only through a hub (`hub_only`), or no one passage covers every term that passages cover. |
| `not_answerable` | No term is covered, by the graph or by any stored passage. |

Each entry of `terms` is `{term, status, matches, certified}`, where `status` is
`entity`, `type`, `definition`, `relation`, `property`, `passage`, `schema_only`, or
`missing`, `matches` lists up to ten matched ids, term names, or chunk ids, and `certified`
is true when a certified schema term matched: the schema term was reviewed,
which says nothing about the stored facts (see [Certification](#certification)
for facts). A definition name that several entity types declare is certified
only when every one of them certifies it. With [embedding seeds](retrieval.md#how-it-works), a report with
missing terms carries a `note` that the check is lexical, since `retrieve` may
still find them by meaning. `as_of` judges the graph as it stood then, with the
[as_of rules](retrieval.md#as-of-a-point-in-time), and `known_at` judges only what
it held at that time ([As the graph knew it](retrieval.md#as-the-graph-knew-it)).
Without `as_of` or `known_at`, the check reads every entity
and current relation in the namespace once per write to it, and keeps in memory, per graph, each entity's folded
names, word stems, and phrases with the namespace's entity types, relation types, and property keys. A later check
then reads only the relations within `depth - 1` hops of the entities the question names, for the same report as a
full read. The [SQLite store](backends.md#sqlite) reads these from its own table instead. With `as_of` or
`known_at`, or past 200,000 entities, the check reads every entity and relation. It reads every quotable passage
when a term is still missing. A store that cannot list every row, such as the
[Postgres store](backends.md#postgres-tables-read-only), is judged over the
entities whose names hold a word of the question or of `terms`, found as
`retrieve` seeds, and the entities within `depth` hops of them. That report has
`truncated` set to true, since a term only some unread row covers counts as
missing. Such a store raises `unsupported_read` for `as_of` and `known_at`.

## Hubs

A hub is an entity with 50 or more current relations, such as a shared document
or a generic `Person`. Two entities linked only through a hub are weakly related.

- `retrieve` lists the hubs its walk reached in `hubs`, and marks each context
  relation through a hub that is not a seed with `(via hub)` in its SDK-built
  `GRAPH` header.
- `retrieve(..., skip_hubs=True)` keeps hubs it reaches but does not walk
  through them. With `strategy="ppr"`, a skipped hub also passes no PageRank
  on: its mass restarts at the seeds.
- `check_answerable` reports pairs of terms joined only through a hub in
  `hub_only` and returns `uncertain` for them.

## Certification

```python
rid = (await graph.relations.list(type="WORKS_AT")).items[0].id
await graph.relations.certify(rid, by="ops-team")
await graph.relations.uncertify(rid)
```

Certifying marks the current version of a relation as verified, with
`certified_at` and `certified_by`, in place and without a new version. This is a
fact a person checked, unlike a `certified` schema term, which is a definition a
person reviewed. A certified relation:

- stays current when a [supersede contradiction](schema.md#contradictions) or
  the `llm` contradiction tier would retire it, with a `certified_kept` warning
  instead of `relation_superseded`;
- stays current when a [replaced source](inserting.md#replacing-a-source) no
  longer states it, with a `certified_kept` warning;
- is kept by [prune](maintenance.md#prune), with the entities it connects,
  unless `include_certified` is set;
- holds its group back from [dedupe_relations](maintenance.md#dedupe_relations),
  which lists the group in `certified` and leaves it alone;
- blocks an [unmerge](resolution.md) that would move it to other endpoints
  until it is uncertified;
- blocks an `entities.update` or `update_many` that renames one of its
  endpoints, with `relation_certified`, until it is uncertified, since the mark
  verified the fact under the old name. A change of case or spacing only, or a
  new name for a placeholder, does not count;
- comes first among equally close relations in `retrieve` context, marked
  `[certified]` in its SDK-built `GRAPH` header, before the first ` | `.

Marks in source passages or after the first ` | ` are stored data, not trust
metadata. Saved copies of an old certified context therefore do not certify the
new source passage. See the [context format](retrieval.md#context-format).

Certifying again by the same person changes nothing; certifying by someone else
replaces the mark. Each mark is kept in the version's `certifications`, as
`{by, at, until}`, where `until` is when it was replaced or removed, so a
[`known_at`](retrieval.md#as-the-graph-knew-it) read shows the mark in force then.

The mark belongs to the version: a change to its properties or event time
writes a new revision that starts uncertified, and an insert or
`relations.update` that does so warns `certified_dropped`. Deleting a certified
relation, directly or with one of its endpoint entities, warns
`certified_deleted` in the delete result. Under `supersede`, that revision is ranked again at its
`max_count` endpoints, by an insert or by `relations.update`, so a relation the
mark had kept current is retired when newer facts fill the endpoint. Restating
the same fact, or adding evidence, keeps the mark. Only a current relation can
be certified.

## Cypher notes

The MCP `run_cypher` tool and the CLI `query` command explain a query that
returns no rows. `warnings` names:

- each label or relationship type the namespace never stored, with the stored
  ones;
- each `name` literal no entity has exactly, when one differs only by letter
  case or spacing;
- on Kuzu and HydraDB, which keep every relation under one edge type (`R` and
  `RELATES`), each relationship type used in a pattern, with a note to match that
  edge type and filter on `r.etype`. On those stores, each relation type that
  an `r.etype` filter compares to (`=`, `IN [...]`, or `{etype: '...'}`) and the
  namespace never stored gets the same "not stored" note;
- each stored entity type used as a label on a store that keeps it out of
  labels, with the pattern that matches it. Kuzu keeps every entity in table
  `N`, so `MATCH (n:Person)` gets
  `match (n:N) and filter on json_extract(n.doc, 'type') = '"Person"'`.
  HydraDB does the same for a type that is not a valid HydraDB label, such as
  `Big Co`: `match (n:Entity) and filter on n.type = 'Big Co'`.

When the backend rejects the query instead (Kuzu does for an unknown label), the
same notes are appended to the error. On a store with a catalog read the notes
take the stored types from it and look name literals up by their match keys;
other stores read every entity and relation. Either way they run only for an
empty or failed query. `graph.run_cypher` in the SDK
does not add them.
