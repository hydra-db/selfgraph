## SelfGraph memory

The `selfgraph` MCP server is long-term memory for this work. Use it on every task.

- At the start of a task, call `retrieve` with the task in one sentence. Use what it returns, and say so when it holds nothing relevant.
- Save what should outlast the session: decisions and their reasons, user preferences, project conventions, fixes that took effort, and facts the user corrects. Call `insert_text` with a short plain summary and a stable `source_id` such as `note:<topic>`.
- To change a saved note, call `insert_text` again with the same `source_id` and `replace_source: true`. Facts only the old text stated are retired.
- Do not save secrets, credentials, or anything you can read back from the code or the docs.
- Keep one namespace per project or person. Call `use_namespace` before reading or writing when the task belongs to another one.
