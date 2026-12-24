# Terminal app

Browse, ask, and repair a graph without leaving the terminal. It works on every store and over SSH.

```bash
uv tool install "selfgraph[tui]"   # or: pip install "selfgraph[tui]"
selfgraph tui
```

Connection flags and `SELFGRAPH_*` variables work as they do for every other
[command](cli.md#connection-flags). `--read-only` turns writes off.

![The history of a graph, newest write first, with one write open and an orange line to the older fact it disagrees with](images/tui.webp)

Thin grey lines join facts. Orange marks only facts that disagree. White marks what you picked.

## Start a project

In an empty graph the app lists the agents it can connect. `enter` runs
[`selfgraph install`](install.md) for the one you pick, in this folder and with
the connection flags you started the app with, then waits for its first write.
`s` reads a folder of text files, as [`sync`](cli.md#sync) does.

## Views

| Key | View | What it shows |
|-----|------|---------------|
| `1` | History | Every write, newest first, with what it added, replaced, or disagrees with. |
| `2` | Ask | An answer from what [`retrieve`](retrieval.md) returns, with a line from each claim to the sentence of the source behind it. |
| `3` | Map | One type of fact as lines between stations. `s` shows the next type, and `p` on two stations finds the way between them. |
| `4` | Facts | Every current fact, by type. `s` sorts them, and `/` filters. |
| `5` | Time | How long each fact held. The arrows move the day, and the graph is read [as of](retrieval.md#as-of-a-point-in-time) it. |
| `6` | Replay | The history played back, a column to an entity. `space` pauses. |
| `7` | Settle | Facts that disagree, one conflict at a time. |
| `8` | Walk | The neighbors of one entity. `down` follows a fact, and the path you took stays lit. |
| `9` | Reach | Everything an entity leads to, a ring to a hop. For [indexed code](code.md) it is what a change could break. |

## Keys

Each view lists its own keys on the last line. These work in all of them:

| Key | Does |
|-----|------|
| `/` | Finds an entity or decision by name or alias. Ask and Facts use it for their own text. |
| `esc` | Goes back. |
| `0` | Returns to today from a past day. |
| `+` | Adds a note. Facts are extracted as [`insert text`](inserting.md#from-text) extracts them, with an LLM only if you configured one. |
| `N` | Opens another namespace in the same store. |
| `C` | Shows or hides what a [code index](code.md) stored. |
| `R` | Reads the graph again. |
| `T` | Switches between light and dark. |
| `?` | Lists the keys. |
| `q` | Quits. |

In Walk, `v` verifies the picked fact or removes its verification, and `x` ends
it now and keeps its history. A click picks, and a second click opens.

A write by an agent or another process appears within a few seconds. A past day
is read-only.

## Settle a conflict

Nothing changes until you press `enter`. The fact you keep is certified in your git name.

| The other fact is | It is |
|-------------------|-------|
| Older than the one you keep | Ended on the day the kept fact began. It still answers `as_of` reads. |
| Newer, or from the same time | Deleted, with its evidence and any decision based on it. This cannot be undone, so it takes a second `enter`. |

A type the schema does not limit is only a guess. Press `b` when both values are
true, and the pair stays hidden until you quit.

## Watch an agent

```bash
selfgraph tui --strip
```

This keeps six lines under your agent, such as in a split pane: what was saved
last, how many facts are true now, and how many conflicts wait for you. `ctrl g`
opens the app, on the first conflict when there is one.

## Motion

The app opens with a short animation, and any key skips it. To turn all motion
off, set `TEXTUAL_ANIMATIONS=none`.
