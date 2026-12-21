# Studio

A local web app to watch what your agent saves, see why it decided, find what a
code change can break, and settle facts that disagree. It works on every store and calls no LLM.

```bash
uv tool install "selfgraph[mcp]"   # or: pip install "selfgraph[mcp]"
selfgraph studio
```

The command prints a link and opens it. Connection flags and `SELFGRAPH_*`
variables work as they do for every other [command](cli.md#connection-flags):

```bash
selfgraph --store sqlite --uri graph.sqlite studio
selfgraph --namespace support studio --port 4800 --no-open
```

| Flag | Meaning |
|------|---------|
| `--port` | The port on `127.0.0.1`. Default `4747`. |
| `--no-open` | Print the link and leave the browser alone. |
| `--read-only` | Browse only. The server then refuses every write. Default `$SELFGRAPH_READ_ONLY`. |

![Studio settling a conflict: the graph around the fact on the left, the two values and their sources on the right](images/studio.webp)

## Agents

The header names the agents that use this graph. Click it for the command that
connects another.

Most views have a button named for the connected agent, such as "Hand to Claude
Code", or "Copy prompt" before one connects. Point at it to read the prompt, click
to copy it, then paste it in the agent.

| Where | What it does |
|-------|--------------|
| "New writes", top right | Appears within seconds of a save made outside Studio. Click it to see the write. |
| Hand-off in Review | Copies the conflicts as a prompt, with ids, dates, sources, and the calls that settle them. |
| Hand-off on an entity | Copies what [`retrieve`](retrieval.md) returns for it. |

An agent needs the [`write` tools](mcp.md#tool-profiles) to settle a conflict. With
the default tools it reports the true value, and you settle it in Review.

## Browse

Decisions first, then entities by type with their latest facts. Search by name or alias. Point at a
row to light it up on the graph. Open an entity to see each fact, its source passage,
its decisions and preferences, and the facts that are no longer true.

The graph shows the 20 most linked entities and their strongest links. "Show 12 more"
adds the next ones. Point at a box for all of its links and what they say. Click an
arrow for its facts.

Click the project name to see what the graph holds and to open another
[namespace](mcp.md#several-graphs) in the same store.

## Decisions

A decision shows its reason, what was chosen, what was passed over, who decided,
the facts it was based on, and the source. The graph draws it as a node joined to
each of them.

## Code

This tab appears once you [index code](code.md). It opens
one level at a time: folders, then files, then functions. Each arrow points at
what a node uses.

| You open | The graph shows |
|----------|-----------------|
| The tab | The folders of the index. An index of 20 files or fewer shows its files. |
| A folder | Its 12 most linked files, or all of them up to 20. "Show 12 more" adds the next ones. |
| A function or class | Its callers on the left, what it calls on the right. |
| A file | The files that use it, its own functions, and the files it uses. |
| A commit or endpoint | What the commit changed, or who requests and handles the endpoint. |
| An arrow | The source lines behind it. |
| Trace a path to | The shortest way between two pieces of code, with the line behind each step. |

The graph draws the strongest links. Point at a node to see all of its links. Click to
open it, drag to move, scroll to zoom. Searching lights up the matches on the
graph, and Enter opens the first one.

The list beside the graph has everything that reaches the code you opened,
nearest first. The hand-off button turns it into a prompt to check before a change.
Raw call sites are left out.

## Read the past

Each dot under the graph is a day when facts changed. Larger means more changes,
orange means a fact stopped being true. Click or drag, and Studio reads
[as of](retrieval.md#as-of-a-point-in-time) that day. Writes are off until you
return to today. `//` marks a long stretch with no change. The timeline appears
once facts changed on two or more days.

## Review

| Item | What it is |
|------|------------|
| Over a schema limit | An entity holds more current facts than the schema's `max_count: 1` allows. |
| Possibly out of date | A guess, for types the schema does not declare. "Both are true" hides it in this browser until a new rival value appears. |
| Suspect words | Common words that extraction stored as a `Thing`. |
| Automatic merges | Entities that [resolution](resolution.md) joined, each with an undo. |
| Facts with no source | Nothing for an agent to cite. |
| Decisions on old facts | A fact the decision was based on is no longer true. |
| Names never described | A fact names an entity that nothing saved. |
| Sources with no facts | Nothing in the source became a fact. The hand-off includes the text to read. |

To settle a conflict, pick the value that is true now. Studio certifies it in your
git name. Each value shows what happens to its fact before you apply:

| The other fact is | Studio | Afterwards |
|-------------------|--------|------------|
| Older than the one you keep | Retires it | It stays in history and answers `as_of` reads. |
| Newer, or from the same time | Deletes it | Every version and its evidence are gone. |

If someone certified an older fact, Studio removes that certification to retire it. When the
schema limits both ends of a type, keeping one fact can retire another entity's. Studio lists
both before you apply.

"Both are true" is for values that do not conflict. Nothing in the graph changes;
Studio stops asking about that pair in this browser.

## Changes

Every stored write as a git graph, newest first. Pick one to see its diff: the
facts it added and removed, its decisions, and its source, with how many facts the
graph held after it and how many of today's open conflicts it already had. Code
relations are not counted there; a code index write lists its files instead. Arrow keys move
through the log. The hand-off button copies the diff with its ids.

| On the graph | Meaning |
|--------------|---------|
| Trunk | Every write: sources, facts, deletions, certifications, and merges. |
| Orange branch | An open conflict. It forks at the oldest of its facts, has a dot where another value was saved, and stays open until you settle it. |
| Grey branch | A fact that was later retired. It rejoins at the write that retired it. |
| No facts | A source that was stored, but nothing it says became a fact. |

The list reads [`graph.diff`](retrieval.md#changes-between-known-times), so edits
to an entity's own fields do not appear.

## Access

Studio listens on `127.0.0.1` only, and its link carries a token that changes on
every start. Requests with another `Host` or `Origin`, another local port included, are refused.
Its API runs only the tools its own pages use, so it never runs raw Cypher.

Studio loads the whole namespace. A code index with 42,000 facts opens in about
four seconds.
