## SelfGraph memory

The `selfgraph` MCP server is read-only long-term memory for this work. Use it on every task.

- At the start of a task, call `retrieve` with the task in one sentence. Use what it returns, and say so when it holds nothing relevant.
- This server cannot save anything. When something should outlast the session, tell the user instead of trying to write it.
- Keep one namespace per project or person. Call `use_namespace` before reading when the task belongs to another one.
