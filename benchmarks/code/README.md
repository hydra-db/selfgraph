# Call resolution benchmark

This benchmark measures how well `graph.code.index` resolves calls. It compares
the `CALLS` and `CONSTRUCTS` edges SelfGraph's resolver produces with the
targets a reference resolver finds for the same call sites:

| Language | Reference |
|----------|-----------|
| Python | [Jedi](https://github.com/davidhalter/jedi), asked `goto` with imports followed at each callee's name. |
| TypeScript and JavaScript | The TypeScript compiler's type checker, through `ts_reference.mjs`. |

Both run in process over the indexer's own parse of the root, without a graph
store. Nothing here is part of the package.

## Running it

```bash
pip install -e ".[code]" jedi
python benchmarks/code/resolve_accuracy.py src/selfgraph
```

For TypeScript, write the compiler's answers first (it loads `typescript` from
`typescript/node_modules`, so run `npm ci` there once):

```bash
node benchmarks/code/ts_reference.mjs path/to/repo reference.json
python benchmarks/code/resolve_accuracy.py path/to/repo --language typescript --language tsx \
  --language javascript --reference reference.json
```

To measure the whole pinned corpus in `corpus.json`, cloning each repository at
its commit, run `run_corpus.py`. It needs Jedi, Node, and `npm ci` in
`typescript/`, and prints one markdown table:

```bash
python benchmarks/code/run_corpus.py --self
```

| Flag | Default | Effect |
|------|---------|--------|
| `--corpus` | `corpus.json` | The corpus file: a list of repositories, each with `name`, `url`, `commit`, `root`, `languages`, `reference` (`jedi` or `checker`), and `license`. |
| `--cache` | `~/.cache/selfgraph-code-corpus` | Where repositories are cloned and checker answers written. |
| `--only` | all | Measure only this repository. Repeat for several. |
| `--self` | off | Also measure this checkout's `src/selfgraph` and `typescript/src`. |
| `--max-files`, `--max-calls`, `--examples` | 400, 400, 20 | As below, per root. Disagreements print on stderr. |
| `--json` | `corpus-results.json` | Where the figures, the date, the commit, and the tool versions are written. |

`resolve_accuracy.py` takes these flags:

| Flag | Default | Effect |
|------|---------|--------|
| `--language` | `python` | Language ids to read. Repeat for several. |
| `--reference` | none | A JSON file of reference answers. Without it, Jedi is asked. |
| `--max-files` | 400 | The most files Jedi is asked about, in path order. |
| `--max-calls` | 400 | The most calls per file Jedi is asked about. |
| `--examples` | 20 | Disagreements to print on stderr. |
| `--json` | none | Also write the figures to this file. |

A reference file is a JSON list with one object per call: `file`, `line`,
`column`, `end_line`, and `end_column` locate the call (paths relative to the
root, lines and columns from 1, columns in characters, the end exclusive), and
`target_file`, `target_line`, `target_column`, and `target_name` locate the
declaration it reaches, with `target_file` null when the reference finds none
inside the root.

## What it reports

Each call site is matched to the reference by its file and span. A reference
answer counts only when it is a single function, method, or class inside the
root; calls into the standard library or dependencies have no in-root target and
are left out.

| Figure | Meaning |
|--------|---------|
| `reference_resolved` | Calls the reference resolves to a declaration inside the root. |
| `selfgraph_resolved` | Calls SelfGraph links with a `CALLS` or `CONSTRUCTS` edge. |
| `agree`, `disagree` | Calls both resolve, to the same or to a different declaration. |
| `unverified` | Calls SelfGraph resolves and the reference does not. |
| `precision` | `agree / (agree + disagree)`: correctness where the reference has an answer. |
| `precision_strict` | `agree / selfgraph_resolved`: counts every unverified call as wrong. |
| `recall` | `agree / reference_resolved`. |
| `edge_precision`, `edge_recall` | The same over distinct caller and target pairs instead of call sites. |
| `honest_rate` | Resolved calls among those whose last name matches a declaration in the root. |

Overload signatures and the body they belong to count as one target, since the
checker names the matching signature and SelfGraph the body. A `new` expression
counts as reaching the class it names, even when that class inherits its
constructor.

## Results

Measured on 2026-12-05 with `run_corpus.py --self`, the pinned grammars, Jedi
0.20.1, and TypeScript 5.9.3, with the resolver as of this commit. The outside
repositories are those in `corpus.json`, chosen for varied styles: a web
framework built from mixins and decorators (sanic), an async HTTP client and
server (aiohttp), a CLI library (typer), a terminal renderer (rich), a schema
validator (zod), a web framework (hono), and a functional utility library
(fp-ts). This repository's own roots are the ones the resolver was developed
against, so the outside rows are the fairer guide.

| Root | Reference | Files | Reference resolved | Precision | Strict precision | Recall | Edge recall |
|---|---|---|---|---|---|---|---|
| `src/selfgraph` (this repository) | Jedi | 73 | 3,768 | 100.0% | 99.5% | 99.7% | 99.7% |
| `typescript/src` (this repository) | checker | 78 | 6,156 | 100.0% | 100.0% | 97.9% | 97.2% |
| [requests](https://github.com/psf/requests) `src/requests` at `3c7baaa` | Jedi | 19 | 273 | 100.0% | 93.8% | 99.6% | 99.6% |
| [sanic](https://github.com/sanic-org/sanic) `sanic` at `5ffc7b3` | Jedi | 132 | 1,107 | 100.0% | 98.2% | 93.4% | 93.3% |
| [aiohttp](https://github.com/aio-libs/aiohttp) `aiohttp` at `472d043` | Jedi | 52 | 1,580 | 100.0% | 97.7% | 95.3% | 95.1% |
| [typer](https://github.com/fastapi/typer) `typer` at `ee53314` | Jedi | 34 | 867 | 100.0% | 97.9% | 97.1% | 96.4% |
| [rich](https://github.com/Textualize/rich) `rich` at `3a109cc` | Jedi | 100 | 2,086 | 100.0% | 86.6% | 96.7% | 95.9% |
| [ky](https://github.com/sindresorhus/ky) at `3541888` | checker | 98 | 1,733 | 100.0% | 100.0% | 96.6% | 98.6% |
| [zod](https://github.com/colinhacks/zod) `packages/zod/src` at `9758cb6` | checker | 333 | 7,811 | 100.0% | 98.1% | 92.5% | 91.1% |
| [hono](https://github.com/honojs/hono) `src` at `717dc17` | checker | 314 | 7,823 | 99.8% | 91.4% | 94.3% | 92.2% |
| [fp-ts](https://github.com/gcanti/fp-ts) `src` at `c0a6472` | checker | 123 | 2,367 | 100.0% | 80.7% | 99.8% | 99.8% |

Two roots disagree with their reference on some calls (rich on one, which
rounds to 100.0%), and each disagreement falls into one pattern:

- hono (14 calls): `router.match(...)` in the router tests. The checker reaches
  the `match` function a class field is set to (`match = match`); SelfGraph
  reaches the `match` method of the `Router` interface the variable is declared
  with.
- rich (1 call): `element.on_enter(context)` on an element built by a factory.
  Jedi names the base `MarkdownElement.on_enter`, SelfGraph the `TextElement`
  override.

The unverified calls are almost all aliases the reference does not follow, such
as `from ._types import is_prepared as _is_prepared` in requests,
`c = _ids._canonical_id` here, or `export const isNonEmpty = NEA.isNonEmpty` in
fp-ts, and receivers whose declared type is a protocol or interface while the
reference sees no in-root target. The calls SelfGraph leaves unresolved go
through parameters whose type comes only from context, such as the `c` in
`app.get('/', (c) => c.req.header())`, through parameters with no annotation,
through destructured names (`const { status } = ...`), through a variable whose
type the reference narrows by `isinstance` or by the order of its assignments,
through classes built by a function call such as a mixin, through a name a
module binds differently on each branch of a conditional import, or through
decorators and protocols that only type inference across call sites would
settle. A variable or attribute with a declared type resolves through that type
whatever is assigned to it later, and one whose assignments disagree with no
declared type stays a call site.
