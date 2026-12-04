# Time and history

`event_time` is when a fact became true. If absent, the write time is used.
`as_of` reads valid time. `known_at` reads what had reached the graph by a write time.
Use an aware datetime or ISO 8601 string; an absent offset means UTC.
CLI and MCP also accept relative times such as `7d`.

Relations and preferences keep revisions. Unchanged upserts do not add a revision.
Decisions update in place. Use `relations.versions(id)` or `preferences.versions(id)`
to inspect history. A retired relation remains visible to historical reads.

Read `references/writing.md` for contradiction retirement and source replacement.
Run `examples/time.py` with an existing relation id to inspect its revisions.
