# Terminal app

Browse, ask, and repair a graph without leaving the terminal. It works on every store and over SSH.

```bash
uv tool install "selfgraph[tui]"   # or: pip install "selfgraph[tui]"
selfgraph tui
```

Connection flags and `SELFGRAPH_*` variables work as they do for every other
[command](cli.md#connection-flags). `--read-only` turns writes off.

![The history of a graph, newest write first, with one write open and orange lines to the older facts that disagree](images/tui.webp)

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
| `3` | Facts | Everything that is true now, by type. `tab` sorts it, and `/` searches it. |
| `4` | Conflicts | Facts that disagree, one conflict at a time. |
| `5` | Map | One kind of fact as lines between names. `tab` shows the next kind, and `p` on two names finds the way between them. |
| `6` | Timeline | How long each fact was true. The arrows move the day, and the graph is read [as of](retrieval.md#as-of-a-point-in-time) it. |
| `7` | Replay | The history played back, a column to an entity. `space` pauses, and `-` hides the chosen column. |
| `8` | Explore | The neighbors of one entity. `down` goes to one, and the path you took stays lit. |
| `9` | Impact | Everything an entity leads to, a ring to a hop. For [indexed code](code.md) it is what a change could break. |

The first line names the views, and a click on a name opens it. The first four cover most days.

## Keys

The last line shows the main keys of a view, and `?` lists all of them. A key does the same in every view:
`enter` opens what you chose, `tab` goes to the next one, `c` copies, and `o` opens the source. These also work everywhere:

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

In Explore, `v` verifies the picked fact or removes its verification, and `x` ends
it now and keeps its history. A click picks, and a second click opens.

A write by an agent or another process appears within a few seconds. A past day
is read-only, and every view shows it as it stood when the day ended, in UTC.

## Settle a conflict

Nothing changes until you press `enter`. The fact you keep is certified in your git name.
Where the schema allows more than one, the newest are picked first, and `space` keeps the chosen one too, in place of the one picked longest ago.

| The other fact is | It is |
|-------------------|-------|
| Older than the newest one you keep | Ended when that fact began. It still answers `as_of` reads. |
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
