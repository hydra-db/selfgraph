# Call resolution benchmark

This benchmark measures how well `graph.code.index` resolves calls. It compares
the `CALLS` and `CONSTRUCTS` edges SelfGraph's resolver produces with the
targets a reference resolver finds for the same call sites:

| Language | Reference |
|----------|-----------|
| Python | [Jedi](https://github.com/davidhalter/jedi), asked `goto` with imports followed at each callee's name. |
| TypeScript and JavaScript | The TypeScript compiler's type checker, through `ts_reference.mjs`. |
| Go | [scip-go](https://github.com/scip-code/scip-go). |
| Rust | [rust-analyzer](https://github.com/rust-lang/rust-analyzer)'s `scip` command. |
| Java and Kotlin | [scip-java](https://github.com/scip-code/scip-java), through the project's Maven or Gradle build. |
| Scala | The Scala 3 compiler's SemanticDB output, turned into SCIP by scip-java 0.10.4's `index-semanticdb`. |
| C# | [scip-dotnet](https://github.com/sourcegraph/scip-dotnet). |
| C and C++ | [scip-clang](https://github.com/sourcegraph/scip-clang), over a `compile_commands.json`. |
| PHP | [scip-php](https://github.com/davidrjenni/scip-php). |
| Ruby | [scip-ruby](https://github.com/sourcegraph/scip-ruby), with every file read as `# typed: true`. |

Jedi and the checker run in process over the indexer's own parse of the root,
without a graph store. The SCIP indexers run in a pinned Docker image each, and
`scip_reference.py` turns the index they write into the same reference file the
checker writes. Nothing here is part of the package.

Lua, Julia, Bash, Elixir, and Solidity have no reference here: none has a SCIP
indexer, and no other resolver for them reports the declaration a call reaches
in a form this benchmark can check. Their rows stay empty rather than rest on a
guess.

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

For any language with a SCIP indexer, index the repository with it, then turn the
index into a reference file. `--prefix` names the measured root relative to the
directory the indexer ran in:

```bash
python benchmarks/code/scip_reference.py path/to/repo/src index.scip reference.json --language go --prefix src
python benchmarks/code/resolve_accuracy.py path/to/repo/src --language go --reference reference.json
```

Each call site the indexer parses is answered with the definition the index
records for the symbol at its callee's name: the last name of `a.b.c(...)`, the
type of `new T(...)`. Only a definition that is a function, method, or type
declared inside the root counts. A call whose callee name is a C or C++ macro
has no target, since no declaration stands for the macro. A call written inside
a macro's arguments, where scip-clang records the references at the macro's
name, takes the reference of the same name recorded there.

To measure the whole pinned corpus in `corpus.json`, cloning each repository at
its commit, run `run_corpus.py`. It needs Jedi, Node, `npm ci` in `typescript/`,
and Docker for the SCIP rows, and prints one markdown table:

```bash
python benchmarks/code/run_corpus.py --self
```

| Flag | Default | Effect |
|------|---------|--------|
| `--corpus` | `corpus.json` | The corpus file: a list of repositories, each with `name`, `url`, `commit`, `root`, `languages`, `reference` (`jedi`, `checker`, or `scip`), and `license`. |
| `--cache` | `~/.cache/selfgraph-code-corpus` | Where repositories are cloned, indexes kept, and reference answers written. |
| `--only` | all | Measure only this repository. Repeat for several. |
| `--self` | off | Also measure this checkout's `src/selfgraph` and `typescript/src`. |
| `--max-files`, `--max-calls`, `--examples` | 400, 400, 20 | As below, per root. Disagreements print on stderr. |
| `--json` | `corpus-results.json` | Where the figures, the date, the commit, and the tool versions are written. |

A `scip` entry also carries an `indexer`: the `image`, pinned by tag and digest,
the shell `command` that writes `/out/index.scip`, and optionally the `platform`
to run it on and the `dir`, relative to the checkout, to run it in. The runner
copies the checkout without its `.git` into `/src` of a new container, runs the
command there, copies the index out to the cache as `<name>-<commit>.scip`, and
removes the container. An index already in the cache is reused, so a run on a
machine that cannot run an image can use an index built elsewhere.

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
constructor, and a constructor counts as the class it belongs to, since one
reference names the constructor where another names the class.

## Results

Measured on 2026-12-05 with `run_corpus.py --self`, the pinned grammars, and the
resolver as of this commit. The references were Jedi 0.20.1, TypeScript 5.9.3,
scip-go 0.2.10, rust-analyzer 1.100.1, scip-java 0.14.1 (Java and Kotlin, through
Maven and Gradle 9), the Scala 3.3.8 compiler with scip-java 0.10.4, scip-dotnet
0.2.16 on the .NET 10.0.100 SDK, scip-clang 0.4.3, scip-php at `71a5b11` on
Composer 2.8.12, and scip-ruby 0.5.1, each in the image `corpus.json` pins. The
Ruby indexes were built with the arm64 macOS build of scip-ruby 0.5.1, since its
linux/amd64 image does not run under emulation on an arm64 host; the corpus
entry still names the image.

The outside repositories are those in `corpus.json`, chosen for varied styles: a
web framework built from mixins and decorators (sanic), an async HTTP client and
server (aiohttp), a CLI library (typer), a terminal renderer (rich), a schema
validator (zod), a web framework (hono), a functional utility library (fp-ts), an
HTTP router and a CLI library (chi, cobra), a byte buffer crate and a JSON crate
(bytes, serde_json), an HTML parser (jsoup), a code formatter (ktfmt), an XML
library (scala-xml), a Markdown parser (markdig), the Lua interpreter and a
key-value store (lua, leveldb), a logger (monolog), and a web server interface
and a CLI toolkit (rack, thor). This repository's own roots are the ones the
resolver was developed against, so the outside rows are the fairer guide.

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
| [chi](https://github.com/go-chi/chi) at `c64ed7d` | scip-go | 90 | 1,252 | 100.0% | 100.0% | 71.2% | 69.4% |
| [cobra](https://github.com/spf13/cobra) at `adbc881` | scip-go | 36 | 2,649 | 100.0% | 100.0% | 94.9% | 95.2% |
| [bytes](https://github.com/tokio-rs/bytes) at `67edc2b` | rust-analyzer | 35 | 1,172 | 100.0% | 91.5% | 31.4% | 34.7% |
| [serde_json](https://github.com/serde-rs/json) at `f51fa15` | rust-analyzer | 72 | 1,307 | 98.4% | 66.0% | 59.7% | 56.0% |
| [jsoup](https://github.com/jhy/jsoup) `src` at `d90d575` | scip-java | 216 | 23,049 | 99.5% | 99.4% | 29.2% | 31.0% |
| [ktfmt](https://github.com/facebook/ktfmt) `core/src` at `086acff` | scip-java | 85 | 1,509 | 95.9% | 95.5% | 46.5% | 43.5% |
| [scala-xml](https://github.com/scala/scala-xml) at `f43cf88` | scip-java | 112 | 1,352 | 98.2% | 94.6% | 56.5% | 58.2% |
| [markdig](https://github.com/xoofx/markdig) `src/Markdig` at `743e6f7` | scip-dotnet | 333 | 3,219 | 99.4% | 94.7% | 33.0% | 37.0% |
| [lua](https://github.com/lua/lua) at `84f4a37` | scip-clang | 68 | 3,253 | 100.0% | 86.8% | 100.0% | 100.0% |
| [leveldb](https://github.com/google/leveldb) at `2946558` | scip-clang | 133 | 1,436 | 95.3% | 82.3% | 15.5% | 17.1% |
| [monolog](https://github.com/Seldaek/monolog) at `6d4cf3a` | scip-php | 229 | 2,605 | 99.0% | 60.9% | 74.2% | 77.0% |
| [rack](https://github.com/rack/rack) at `2e175f4` | scip-ruby | 95 | 3,295 | 90.1% | 78.2% | 46.0% | 46.7% |
| [thor](https://github.com/rails/thor) at `7028654` | scip-ruby | 80 | 1,517 | 67.1% | 64.5% | 21.6% | 44.7% |

Among the Python and TypeScript roots, two disagree with their reference on some
calls (rich on one, which rounds to 100.0%), and each disagreement falls into one
pattern:

- hono (14 calls): `router.match(...)` in the router tests. The checker reaches
  the `match` function a class field is set to (`match = match`); SelfGraph
  reaches the `match` method of the `Router` interface the variable is declared
  with.
- rich (1 call): `element.on_enter(context)` on an element built by a factory.
  Jedi names the base `MarkdownElement.on_enter`, SelfGraph the `TextElement`
  override.

Their unverified calls are almost all aliases the reference does not follow, such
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

The other languages, by their main causes of missed and wrong calls:

- Go: a package that imports its own module's root package (`chi.NewRouter()`
  from `middleware/`, under the module path `github.com/go-chi/chi/v5`) leaves
  those calls unresolved, as do receivers declared with `var cmd = &Command{}`
  or bound by a type assertion (`c := in.(*Command)`).
- Rust: calls from `tests/` and `benches/`, which reach the library through its
  crate name (`use bytes::Bytes`), stay unresolved, as do methods reached through
  a generic bound (`self.read.peek()` with `R: Read`). Most unverified calls are
  `Err(...)`, which resolves to an associated `type Err` in the same file.
- Java: test classes in `src/test/java` that share their packages with
  `src/main/java` resolve 8% of their calls against 84% for the main tree. The
  disagreements are overloads: `el.attr("name")` reaches the two-argument
  `Element.attr` override, not the one-argument `attr` that `Element` inherits
  from `Node`.
- Kotlin: constructor calls of classes in another package
  (`AligningCommentsHelper(input)`) stay unresolved, and a local function loses
  to a member of the same name (`newParagraph(i)`).
- Scala: members an object inherits from a trait (`XML.loadString`) and case
  class construction without `new` (`Text("...")`) stay unresolved.
- C#: a type in another directory is not found, whatever its namespace and the
  file's `using` directives (`ThrowHelper.ArgumentNullException(...)`,
  `new SourceSpan(...)`), nor is an extension method called on its receiver.
- C: every call scip-clang resolves is resolved; the unverified calls are in code
  the preprocessor drops, such as `lua_assert(...)` arguments.
- C++: `.h` headers are read as C, so a class declared `class LEVELDB_EXPORT
  Slice` is owned by the export macro, a free function returning `std::string`
  is declared as a method of `std`, and calls through a pointer to a class
  declared in a header (`builder->Add(...)`) stay unresolved. CLI11 and Catch2
  were candidates, but indexing them stops on a declaration name that spans a
  line break (a definition whose return type follows a macro such as
  `CLI11_INLINE`), so leveldb is the only C++ row.
- PHP: methods a test inherits from a base class in `src/` (`$this->getRecord()`)
  stay unresolved, and built-in functions resolve to class methods of the same
  name (`substr(...)` to `Utils::substr`, `fwrite(...)` to
  `SocketHandler::fwrite`), as does `new \DateTimeImmutable` to a class of that
  name in the root. Most unverified calls are on locals scip-php does not type.
- Ruby: a bare call inside a module resolves to a method of the same name in an
  unrelated class (`get_header` in `Rack::Request::Env` to
  `Rack::Response#get_header`, `run` in `Thor::Actions` to `Thor::Command#run`),
  as do Kernel methods such as `fail` and `include`; qualified constants such as
  `Rack::MockRequest.new` stay unresolved.
