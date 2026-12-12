# Time and history

`event_time` is when a fact became true. If absent, the write time is used.
`as_of` reads valid time. `known_at` reads what had reached the graph by a write time.
Use an aware datetime or ISO 8601 string; an absent offset means UTC.
CLI and MCP also accept relative times such as `7d`.
`valid_from` and `valid_to` on `relations.list`, `search`, `retrieve`, and `neighbors` read a
range of event time instead of `as_of`: what held at some point in it, or with
`valid_mode="starts"`, what took effect in it. They combine with `known_at`, not with `as_of`.

Relations and preferences keep revisions. Unchanged upserts do not add a revision.
Decisions update in place. Use `relations.versions(id)` or `preferences.versions(id)`
to inspect history. A retired relation remains visible to historical reads.

Read `references/writing.md` for contradiction retirement and source replacement.
