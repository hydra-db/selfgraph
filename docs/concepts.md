# Concepts

SelfGraph stores named things as **entities** and links between them as
**relations**. A **schema** names the entity and relation types and can set
rules, such as how many employers a person can have at once.

## Finding context

A **seed** is a starting entity for retrieval. SelfGraph can find seeds from
query words, or you can pass entity IDs you already have. The traversal follows
relations from those seeds and returns a subgraph with context for the question.

A **hub** is an entity with many connections. Passing through one can link
otherwise unrelated parts of the graph, so context marks such links as weaker
evidence. See [Retrieval](retrieval.md) for the traversal options.

A **certified** relation carries an explicit confirmation recorded in the graph.
Retrieval marks certified facts, and automatic contradiction handling preserves
them. See [certification](trust.md#certification) for how to record or remove
that confirmation.

## Two clocks

**Effective time** records when a fact applies. Pass `as_of` to recover the
facts that applied at a point in time, using the records the graph holds now.

**Known time** records when the graph learned a fact or a correction. Pass
`known_at` to limit a read to what had been recorded by that time. For example,
an employment change reported in June may take effect in May. A May read can
show the new employer today, while a read limited to what was known in May
still shows the old employer.

## Changing facts and resolving names

**Supersede** is a contradiction mode. If a schema allows one current employer
and a newer employment relation arrives, this mode retires the older relation.
The old relation stays in history and can still appear in a time-aware read.

When an operation **settles** an endpoint, it re-evaluates which relations can
stay current under that endpoint's schema limit. For example, removing the
latest employer can bring an earlier relation back into effect.

**Entity resolution** links a new mention to an existing entity. If two company
names have the same external identifier, the resolver can keep them under one
entity. The merge is recorded and can be undone.

Follow the [tutorial](tutorial/README.md) to try these behaviors in a local
graph.
