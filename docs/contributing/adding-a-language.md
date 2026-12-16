# Adding a code index language

Both SDKs read the same language table and queries, so one change parses a
language in Python and TypeScript alike. A language needs a tree-sitter grammar
published at one version on both PyPI and npm; without one it stays recognized
but skipped with `no_grammar`, like Swift ([Languages](../code.md#languages)).

## The language table

Add an entry to `src/selfgraph/code/languages.json`, copying a close language:

- `id`, `name`, and `extensions` (lowercase, with the dot).
- `grammar`: the PyPI package, its module and language function, the npm package,
  its `.wasm` file, and the one `version` both registries publish.
- `declarations`: grammar node types mapped to the kinds in `types`, such as
  `"function_declaration": "function"`.
- `calls` and `imports`: the node types that call and import, and the steps that
  read the callee or module from them.
- `resolve`: how calls and imports find their target, such as module `suffixes`,
  `initializers` for constructors, and the `queries` it reads.

A language that reuses another's tables names it with `"tables"`, as `tsx` does.

## Queries

Put a query file in `src/selfgraph/code/queries/<id>.scm` when the table cannot
express a rule. Python loads it by name; TypeScript imports it in
`typescript/src/code/queries.ts`, so add the import and the `QUERIES` key there.

## Grammar pins

Pin the grammar in the `code` extra in `pyproject.toml` and in
`peerDependencies` and `peerDependenciesMeta` (optional) in
`typescript/package.json`, at the version in the table.
`tests/test_code_ignore.py` checks that every npm package matches its PyPI name.

## Fixtures and tests

1. Add a small project file under `tests/fixtures/code/<language>/` with a
   declaration of each kind the language declares, an import, and a call.
2. List the ids it must produce in `BY_LANGUAGE` in `tests/test_code.py` and in
   `typescript/test/code.test.ts`; both suites skip a language whose grammar is
   not installed.
3. Add resolution cases to `tests/test_code_resolve.py` and
   `typescript/test/codeResolve.test.ts` when the language resolves imports or calls.
4. Add the row to the table in [Code](../code.md#languages).

Run `make test`, then the code suites with the `code` extra installed:
`python -m pytest tests/test_code*.py` and `npx vitest run test/code*.test.ts` in
`typescript/`.
