# Code

`graph.code.index` parses a codebase into a graph of files, declarations, module
references, call sites, and HTTP endpoints, links each call, import, and base type
whose target it can settle, and writes it through the normal insert path. Every
fact carries evidence that quotes the lines it came from, so an answer can cite a
file and a line. Read the graph back with the usual tools: `retrieve`,
`neighbors`, `find_path`, `entities`, `relations`, and raw Cypher, and follow
calls transitively with [`graph.code.impact`](#impact).

The indexer parses source files without executing them. It never runs the
project, installs its dependencies, starts a language server, or runs a build.
Only an explicit remote URL root fetches a repository.

```bash
pip install "selfgraph[code]"
```

```python
from selfgraph import SelfGraph, KuzuStore

graph = SelfGraph(KuzuStore("code.kuzu"), namespace="myapp")
result = await graph.code.index("./myapp")
print([(f.path, f.status) for f in result.files])
near = await graph.neighbors("file:src/app.py", direction="out", depth=2)
```

```ts
import { KuzuStore, SelfGraph } from "@hydradb/selfgraph";

const graph = new SelfGraph(new KuzuStore("code.kuzu"), { namespace: "myapp" });
const result = await graph.code.index("./myapp", { languages: ["typescript"] });
```

`SyncSelfGraph` has the same `graph.code.index`. Give each codebase its own
namespace.

## Options

| Option | Default | Meaning |
|--------|---------|---------|
| `roots` | | One directory, or up to eight that form one graph. With several, each path starts with its root's directory name, so the roots need different names and must not overlap. |
| `ref` | remote default branch | Branch, tag or commit for every remote root; rejected when all roots are local. |
| `languages` | every language whose grammar is installed | Language ids to index, such as `["python", "typescript"]`; `typescript` also selects `.tsx` files. Files of other languages are skipped as `not_selected`. |
| `ignore` | none | Extra patterns in `.gitignore` syntax, applied at each root after its `.gitignore` and `.selfgraphignore` files. |
| `remove_missing` | `True` | Retire the files indexed before that this run did not index, except the ones skipped for their language, grammar, or being unreadable, and files under an unreadable directory. See [Incremental runs](#incremental-runs). |
| `limits` | `files` 5000, `file_bytes` 1 MiB, `total_bytes` 50 MiB, `entries` 200000, `entities` 200000, `relations` 500000 | Bounds on the run. Pass only the ones to change. A file over `file_bytes` is skipped; going over any other bound raises before anything is written. |

## Remote repositories

A root may be an `https://`, `http://`, `ssh://`, `git://`, or `file://` git URL,
or an SSH path such as `git@example.test:team/app.git`.

```python
result = await graph.code.index("https://example.test/team/app.git", ref="v1")
```

```ts
const result = await graph.code.index("https://example.test/team/app.git", { ref: "v1" });
```

On MCP, local repository URLs are resolved and checked against the server's
working directory before any checkout or fetch. This includes `file://`,
`file:/absolute/path`, and `file:relative/path` forms. Percent escapes are decoded
and symbolic links are resolved on the source, so neither can bypass containment.
The repository's git directory and the common directory its `.git/commondir`
names must resolve inside the working directory too.
Every source in the call is checked before the first checkout. An outside source
raises `invalid_argument` with `field="roots"`. True network URLs and SSH paths
remain remote. SDK and CLI calls may index file URLs outside their working directory.

Only a URL root fetches. Local directories never access the network. Each remote
run initializes a fresh temporary repository, fetches only the requested ref at
depth 1, and checks it out without submodules. This works for branch names, tags,
and commit SHAs. The temporary directory is removed after success or failure.
The project is never run, built, or installed. Git must be installed; authentication
uses the user's existing git configuration. There is no checkout cache.

Git never prompts for credentials (`GIT_TERMINAL_PROMPT=0`). Each git command
gets 300 seconds, and an HTTP fetch that moves under 1000 bytes a second for 60
seconds stops. A command that runs out of time is killed with every helper it
started, and the call raises `invalid_argument` with `field="roots"` and a message
saying git did not finish in time. The MCP server fetches remote roots only when
it is [started with the opt-in](mcp.md#indexing-code).

Remote source paths always start with the last URL path segment without `.git`,
so `app.git` produces `app/src/main.py` even for a single root. Result `roots`
uses that repository name rather than the temporary path or a credentialed URL.
Multiple roots still require different directory names. Use a separate namespace
per codebase, as with local indexing. Fetch and ref failures, including missing
git, raise `invalid_argument` with `field="roots"` and a message suggesting what
to check. Git output and URLs are omitted from errors.

## Languages

| Language | Id | Extensions | Declarations | Imports | Calls |
|----------|----|------------|--------------|---------|-------|
| TypeScript | `typescript`, `tsx` | `.ts` `.mts` `.cts`, `.tsx` | functions, generator functions, declared functions, classes, methods and method signatures, interfaces, type aliases, enums, namespaces, `const f = () => ...` and class fields holding a function | `import`, `export ... from`, `require()`, `import()` | calls, `new` |
| JavaScript | `javascript` | `.js` `.jsx` `.mjs` `.cjs` | functions, classes, methods, `const f = () => ...`, class fields holding a function | same as TypeScript | calls, `new` |
| Python | `python` | `.py` `.pyi` | functions, classes; a function in a class is a method | `import`, `from ... import` | calls |
| Java | `java` | `.java` | classes, records, interfaces, annotation types, enums, methods, constructors | `import` | method calls, `new` |
| Go | `go` | `.go` | functions, methods (named by receiver type), structs, interfaces, other types | `import` | calls, exported composite literals |
| Rust | `rust` | `.rs` | functions (methods inside `impl`, named by its type), structs, unions, enums, traits, type aliases, modules | `use` | calls |
| C | `c` | `.c` `.h` | function definitions, structs, unions, enums with a body, typedefs | `#include` | calls |
| C++ | `cpp` | `.cc` `.cpp` `.cxx` `.hpp` `.hh` `.hxx` `.cu` `.cuh` | as C, plus classes, namespaces, and `Type::method` definitions | `#include` | calls |
| C# | `c_sharp` | `.cs` | classes, records, structs, interfaces, enums, namespaces (block and file-scoped), methods, constructors | `using` | calls, `new` |
| Kotlin | `kotlin` | `.kt` `.kts` | classes, interfaces, objects, type aliases, functions (extension functions are named by receiver type) | `import` | calls |
| Ruby | `ruby` | `.rb` `.rake` | modules, classes, methods, singleton methods | `require`, `require_relative` | calls |
| PHP | `php` | `.php` `.phtml` | namespaces, classes, interfaces, traits, enums, functions, methods | `use` | function, method, and static calls, `new` |
| Shell | `bash` | `.sh` `.bash` | functions | `source`, `.` | commands |
| Lua | `lua` | `.lua` | named functions | `require()` | calls |
| Scala | `scala` | `.scala` `.sc` | classes, objects, traits, enums, types, functions | `import` | calls |
| Elixir | `elixir` | `.ex` `.exs` | `defmodule`, `def`, `defp`, `defmacro` | `alias`, `import`, `require`, `use` | calls |
| Solidity | `solidity` | `.sol` | contracts, libraries, interfaces, structs, enums, user types, functions, modifiers | `import` | calls |
| Julia | `julia` | `.jl` | modules, functions in long and short form (`f(x) = ...`), macros, structs, mutable structs, abstract types | `using`, `import`, `include("file.jl")` | calls, broadcast calls, macro calls |

A `.h` header is read as C++ when its root holds C++ sources and the header uses
C++ syntax, such as a class, a namespace, or a template. Export and annotation
macros the grammar cannot parse, such as `class EXPORT Name` or a trailing
`GUARDED_BY(mu)`, are read as blank space, and so are the directives of an `#if`
block without an `#else`, so its body parses as plain code.

Swift (`.swift`), Dart (`.dart`), R (`.r`), and SQL (`.sql`) are recognized but
not parsed yet: no grammar for them is published at one version on both PyPI and
npm, so the two SDKs could not build the same graph. Their files are skipped with
the reason `no_grammar`.

Parsing works on syntax alone. A file with a syntax error is still indexed with
what the parser recovered, and each error line is reported as a notice.

## The graph

| Entity type | Id | Name | Properties |
|-------------|----|------|------------|
| `File` | `file:<path>` | the path | `path`, `language`, `lines`, `digest` |
| `Function`, `Method`, `Class`, `Interface`, `Struct`, `Enum`, `Type`, `Namespace` | `<type>:<path>:<qualified name>` | the qualified name, such as `Service.run`; the plain name is an alias | `path`, `language`, `line`, `column`, `end_line`, `end_column`, `signature` (the first line, up to 500 characters) |
| `Module` | `module:<language>:<name>` | the module as imported; a Python relative import inside a package that sits at the top of a root or of `src/` is named by its dotted module name, so `from .core import x` and `import pkg.core` share one module, and any other relative import by the path it leads to | `language`, `relative` |
| `Table` | `table:<path>:<model qualified name>` | the mapped table name | `path`, `language` |
| `CallSite` | `callsite:<path>:<callee>` | the callee as written, such as `self.store.get` | `path`, `language` |
| `Endpoint` | `endpoint:<METHOD> <path>` | the method and path, such as `GET /users/{id}` | `method`, `path` |

| Relation | From | To | Properties |
|----------|------|----|------------|
| `CONTAINS` | a file, or the declaration a declaration is nested in | the declaration | `line` |
| `USES_MODULE` | a file | a module it imports | `lines` |
| `IMPORTS` | a file | an indexed file one of its imports names | `lines`, `resolution` |
| `REEXPORTS` | a file | an indexed file it re-exports from, as in `export * from "./helpers"` or `export * as ns from "./helpers"` | `lines`, `resolution` |
| `CALL_SITE` | the innermost declaration around the call, or the file for top-level code | the call site | `lines` |
| `CALLS` | the caller, as for `CALL_SITE` | the function or method the call reaches | `lines`, `resolution` |
| `CONSTRUCTS` | the caller, as for `CALL_SITE` | the class or other type the call builds | `lines`, `resolution` |
| `REFERENCES` | the innermost declaration around a function passed as an argument or assigned by name, as in `map(helper, xs)` or `p.then(helper)`, or the file for top-level code | the function or method the name resolves to | `lines`, `resolution` |
| `EXTENDS` | a type | an indexed type it names as a base | `lines`, `resolution` |
| `MAPS` | a recognized model class | its table | `lines`, `resolution` (`declaration`) |
| `READS`, `WRITES` | a function or method | a table reached through a recognized model surface | `lines`, `resolution` (`member`) |
| `IMPLEMENTS` | a type that is not an interface | an indexed interface it names as a base | `lines`, `resolution` |
| `EXPOSES` | the handler of an HTTP route, see [Endpoints](#endpoints) | the endpoint | `lines`, and `resolution` for a handler passed by name |
| `REQUESTS` | the caller of an HTTP client call, as for `CALL_SITE` | the one endpoint its literal path matches | `lines` |

A method defined outside its type, such as a Go method, a Rust `impl` method, a
C++ `Type::method` definition, or a Kotlin extension function, is qualified by
that type: `func (s *Store) Read()` is `Store.Read`. A Julia method of another
module's function keeps its qualifier, so `Base.show(io, c) = ...` is named
`Base.show`, and a Julia macro is named as it is called, `@twice`. Lines and
columns count from 1, and columns count characters. JavaScript and TypeScript share the module
language `javascript`, and C and C++ share `c`.

## Resolution

Resolution never guesses: a call or import is linked only when what the source
and the project files say settles its target, and `resolution` records how
(`scope`, `import`, `member`, or `path`). Anything else stays a call site or a
module. Nothing is matched by a name's spelling alone.

An import that names a file inside the roots links the two files with `IMPORTS`,
or `REEXPORTS` for a re-export, and `resolution` is `path`. The file is found the
way the language finds it: Python reads leading dots and packages with their
`__init__.py` and looks for a module next to the importing file, in its parent
folders, at the top of the roots, and in a top-level `src/` folder, so tests
reach a package kept under `src/`; JavaScript and TypeScript try the usual extensions and `index`
files. An import that names a declaration rather than a file, such as a Java,
Kotlin, or PHP class or a Rust function, links to the file that declares it. A
plain Python import of a standard library module, such as `import json`, is
looked up only at the top of the roots, never next to the importing file, so a
sibling `json.py` inside a package does not capture it. A Python import whose
first name is a top-level package folder in the index (one with an `__init__.py`
whose parent holds none, so a stub-only folder such as `typings/requests` does
not count) but that reaches no indexed file, as for a package kept under
a folder other than `src/`, gives an `unresolved_import` notice, since calls
through it are not linked.

A call is linked to a declaration only when the scopes around it determine the
target: a plain name such as `helper()` resolves to the nearest declaration of
that name in an enclosing scope, and `resolution` is `scope`. When the nearest
binding is an import, such as `from a import helper` or
`import make, { Widget } from "./widget"`, the call follows it to the
declaration that file binds at its top level, through re-exports,
`export *`, and `export * as ns` (so `bar.ns.helper()` reaches `helper`), and
`resolution` is `import`. A Python decorator is a call too:
`@logged` calls `logged` the way `@deco_arg(3)` calls `deco_arg`. A name bound to a variable in a
nearer scope resolves only when every assignment to it there names the same
declaration, as in `f = helper`. A parameter and a name neither declared nor
imported stay call sites only. Every call keeps its `CALL_SITE` either way.

A call through a receiver resolves when the receiver names a type. `self.render()`
or `this.render()` finds `render` on the enclosing class, `super.render()` on its
bases other than the interfaces a class implements, and in Java, C#, Kotlin,
Scala, C++, Ruby, and Solidity a bare `render()` inside a class finds it the same
way; `resolution` is then `member`. A module or
type qualifier, such as `util.tweak()` or `Widget.create()`, follows the import
or declaration that binds it, and `resolution` says which (`import` or `scope`).
A member the type does not declare is looked up through its bases, nearest
first; Scala looks through the traits a type mixes in last to first. In Java,
C#, Kotlin, and Scala the number of arguments picks among overloads: the nearest
type with an overload that accepts the count wins, and when that type has one
such overload and a farther type has another with different parameter types,
the call stays a call site. A bare name that a class's field holds, such as
`root` in `root.attr("id")`, resolves through the field's type. A Kotlin or
Scala function declared inside a function shadows a member of the same name
when it accepts the arguments. A C# extension method (`this Document doc`) and a
Kotlin extension function (`fun String.shout()`) resolve on a receiver whose
class or base they extend, on a receiver whose declared type outside the roots
they name, or, when nothing is known of the receiver and no type declares a
member of that name, when the file sees only one of that name.

A receiver held in a variable, parameter, or field resolves through the type it
holds, and `resolution` is `member`. The type comes from a declared type such as
`store: Widget` or `items: list[Item]` (a `for` loop over it binds an `Item`), a
constructor call such as `w = Widget()`, an `isinstance` check, or a call to a
function whose declared return type, or the one type all its `return`
statements agree on, is a class. When the bindings of a variable in its scope
disagree, or nothing names its type, as for `service.save()` on an untyped
parameter, the call stays a call site.

A type that names a base declared inside the roots links to it with
`IMPLEMENTS` when the base is an interface and the type is not, and with
`EXTENDS` otherwise. The evidence quotes the base as written, and `resolution`
says how its name was bound.

Other languages find imported files their own way. Go reads the module path in
`go.mod`, an import names every file of a package directory, and its package
name is the last path segment before a major version suffix such as `/v5`. Rust
follows `crate::`, `self::`, and `super::` from the crate root and `mod.rs`
files, modules declared inline in a file, and the package and `[lib]` names in
`Cargo.toml`, so tests, benches, and examples reach `src/lib.rs` through the
crate name. A Rust receiver typed by a generic parameter resolves to the one
trait inside the roots that bounds it, a same-named method defined in impls in
several files stays ambiguous, and a call never resolves to a type alias or an
associated type. Java, Kotlin, Scala, and C# group files by the package or
namespace they declare, wherever they sit, so `src/test/java` sees the classes
of `src/main/java` in the same package; an import or `using` names a package, a
class, or a nested class, Scala imports also resolve relative to the enclosing
packages, and C# `using static`, `global using`, and aliases work too. A C# `#if`
block keeps only its first branch, and a Kotlin `context(...)` line before a
declaration is read as blank. PHP maps a namespace to folders, and C, C++, Ruby,
Shell, Lua, and Solidity look next to
the file and at each root. A Julia `include("file.jl")` names the file next to
the including file, while `using` and `import` name modules, not files. In
TypeScript and JavaScript, `paths` and `baseUrl` in a `tsconfig.json` or
`jsconfig.json` map aliases such as `@lib/*`, and the `name` in a
`package.json` maps that package to its `source`, `module`, or `main` file, so
roots indexed together resolve across each other. These project files are
read only at the top of each root, and never run. A `go.mod` or `Cargo.toml`
deeper in a root, as in a monorepo indexed from its top, is not read and gives a
`nested_project_file` notice; index its folder as a root of its own.

A plain name that no enclosing scope or import binds is looked up in the
language's package, with `resolution` `scope`:

- Go: the files in the same directory.
- Java, Kotlin, and Scala: the files that declare the same package, and the
  packages a chained Scala `package` clause opens; C#: the enclosing namespace
  and each namespace around it. A name two files declare stays unresolved, unless
  only one of them parses without errors.
- C, C++, Ruby, Shell, Solidity, and Julia: first the files a file includes or
  requires, directly or through others, nearest first.
- C, C++, Ruby, PHP, and Julia: then the whole root. The name resolves only
  when exactly one file of the same language in the same root declares it at its
  top level; two definitions leave the call a call site. A Julia `module` block
  does not open a scope, so the functions in it count as top level. A C or C++
  `static` function is never visible from another file, and a definition in
  another root is never used. C and C++ do not see each other this way, and `.h`
  headers count as C.

A call on another call's result, such as `make().render()` or
`super().__init__()`, resolves through the type the inner call returns, with
`member`. A Lua module that returns a table, as in `local M = {}` and
`return M`, exposes the functions defined on it, so `util.helper()` after
`local util = require("util")` reaches `M.helper`.

## Impact

`graph.code.impact` follows `CALLS`, `CONSTRUCTS`, and `REFERENCES` from a code
entity to a fixpoint, past the 4 hops of `neighbors`: with `direction="in"` (the default)
it lists everything that reaches the entity, which is what a change to it can
break, and with `"out"` everything it reaches. While it follows `CONSTRUCTS`,
the walk also takes the `CONTAINS` relation between a class and its
constructor, so constructing a class reaches what the constructor calls, and
the callers of a constructor include the code that builds its class. A
constructor is a method named by the language's `initializers`, such as
`__init__` or `constructor`, or with `named_initializers` a method named after
its class, as in Java and C#.

```python
callers = await graph.code.impact("function:src/app/models.py:format_name")
for hit in callers.reached:
    print(hit.distance, hit.entity.id, hit.via.from_entity)
```

```ts
const callees = await graph.code.impact("function:src/app/main.py:main", { direction: "out", max_depth: 3 });
```

| Option | Default | Meaning |
|--------|---------|---------|
| `direction` | `"in"` | `"in"` for what reaches the entity, `"out"` for what it reaches. |
| `types` | `CALLS`, `CONSTRUCTS`, `REFERENCES` | The relation types to follow instead, such as `["CALLS", "IMPORTS"]`; with a schema, an alias matches its type. |
| `max_depth` | none | The most hops. Without it the walk goes on until nothing new is reached. |
| `limit` | 500 | The most entities to return. `truncated` is true when more were reachable. |
| `as_of`, `known_at` | now | Walk the relations valid then, or only what the graph held then, as `neighbors` does. |
| `at_commit` | none | Walk the graph as indexed at a git commit; see [Reading at a commit](#reading-at-a-commit). |

The result has `start`, `reached`, and `truncated`. Each entry in `reached` is
`{entity, distance, via}`: `distance` counts hops from the start, and `via` is
the relation that first reached the entity, the lowest relation id among those
from the level before. The walk is breadth first, so entries come nearest
first, then by id, and the same graph always gives the same result. It reads
one batched adjacency per hop and stops once `limit` entities are reached, and
skips deleted entities. A missing start raises `NotFoundError`.

From the CLI, run `selfgraph code impact ID`, with `--out` for callees
([CLI](cli.md#code-impact)). The MCP tool is the read-only `code_impact`.

### Impact of a change

`graph.code.change_impact` (`changeImpact` in TypeScript) starts from a diff
instead of an id. It takes unified diff text, such as `git diff` prints, or
each path's changed `[start, end]` line ranges, and the same options as
`impact`. Each changed range maps to the innermost declarations whose `line`
to `end_line` it overlaps, or to the `File` when it falls in none. A hunk that
only deletes lines maps to the declaration around the place it deleted from. A
file the diff reports as renamed counts as changed in full, and the declarations
indexed under its old path as deleted.
The walk then starts from all of them at once.

```python
import subprocess

result = await graph.code.change_impact({"src/stats.py": [(2, 2)]})
diff_text = subprocess.run(["git", "diff"], capture_output=True, text=True, check=True).stdout
result = await graph.code.change_impact(diff_text, max_depth=2)
```

```ts
const result = await graph.code.changeImpact({ "src/stats.py": [[2, 2]] });
```

The result has `changed` (the declarations and files the diff touches, by
id), `reached` (as in `impact`, counting hops from the nearest changed entity),
`deleted`, `notices`, and `truncated`. `deleted` lists the ids of the
declarations the diff removed: retired declarations of the file whose last
indexed lines overlap the removed lines. A path the graph has not indexed
gives an `unknown_path` notice, and a range in no declaration a
`no_declaration` notice, instead of failing the call. Index the new side
first, with `code index` or the git hook; the diff itself is not indexed.

From the CLI, `selfgraph code impact --diff main...HEAD` runs
`git diff --unified=0` on the range, and `--since REF` is short for
`--diff REF...HEAD`, so it compares committed changes only and leaves out
uncommitted ones. Run it from the folder you indexed, so the diff's paths
match the indexed ones. An index of several roots, such as
`code index packages/api packages/web`, can't be matched from one folder.
`code_impact` takes the diff or the ranges as `changes`.

### Reading at a commit

When a root is in a git work tree, each `code index` run records its `HEAD`
commit once it has written and removed every file, as a new version of the
source `git-commit:<sha>` with `{"commit": "<sha>"}` in its metadata. A run
records the commit only when every file it indexed under that root matches it:
an uncommitted change or an untracked file leaves the commit out. A remote root
records the commit it fetched. A root outside git records nothing.

`at_commit` on `code.impact`, `code.change_impact`, `neighbors`, and
`retrieve` reads the graph as it stood at the end of the newest run that
recorded that commit, so a revert, a file rewritten only because another file
changed, and a deleted file all read as the commit has them. It sets
`known_at` to that time, so `known_at` and `at_commit` cannot both be given,
while `as_of` or a `valid_from` and `valid_to` range on `neighbors` and
`retrieve` still applies. A
short SHA works when it matches one recorded commit; when it matches several,
the call raises `ValidationError` naming them.

```python
result = await graph.code.impact("function:stats.py:total", at_commit="abc1234")
```

```ts
const result = await graph.code.impact("function:stats.py:total", { at_commit: "abc1234" });
```

A commit that was never indexed with a clean work tree has no record. Then
`at_commit` runs `git rev-list` in the current folder and takes the nearest
ancestor that has one; index on commit with `code hook install` to record each
commit. With no recorded ancestor, or outside the repository, it raises
`NotFoundError`. Commits that were never indexed are not back-filled.

From the CLI, pass `--at-commit SHA` to `code impact`, `neighbors`, and
`retrieve`; the MCP `code_impact`, `neighbors`, and `retrieve` tools take
`at_commit`.

## Commits

`graph.code.commits` records the commit messages of local git folders as
sources, linked to the code they change. It reads `git log` of `revisions`
(default `HEAD`, or a range such as `main..HEAD`), at most `limit` commits per
folder (default 100), and only the commits that touch the folder. It takes the
same roots as `code index` and names paths the same way (prefixed with each
root's folder name when there are several), so index the same roots first.

```python
result = await graph.code.commits("./myapp", revisions="main..HEAD")
result = await graph.code.commits(
    "./myapp",
    revisions="main..feature",
    pull_request={"number": 42, "title": "Guard avg", "body": "Avoids a division by zero."},
)
```

```ts
const result = await graph.code.commits("./myapp", { revisions: "main..HEAD" });
```

- Each commit is a source with id `commit:<sha>`, its message as text, its
  commit time as event time, and its `author`, `parents`, and changed `files`
  as metadata.
  These sources are separate from the `git-commit:<sha>` markers
  `code index` records for [`at_commit`](#reading-at-a-commit): `code commits`
  never writes or retires a marker, and `at_commit` never reads a `commit:`
  source.
- Its `Commit` entity (`commit:<sha>`, named after the subject line with
  control characters such as tabs turned into spaces, with `sha`, `author`,
  `parents`, and `committed_at`) links with `CHANGES` to each indexed `File`
  the commit touches. When the indexed file is the one the
  commit left (the file on disk has the indexed text, and git would store it as
  the commit's blob, after line ending conversion and filters), it also links
  to the innermost declarations its added lines fall in, as `change_impact`
  maps them. A merge commit counts its changes against its first parent.
- A commit whose message and links are unchanged costs no write. Commits never
  change, so a later run only adds links, for example once the files are
  indexed, and retires none.
- With an LLM configured, extraction also reads each message it writes, with
  the graph's extraction settings. A commit whose message is unchanged costs
  no call, even when its links change. Without one, only the deterministic
  facts above are written.
- With the graph's `redact` setting on (the default), messages and the pull
  request title and body are masked before they are hashed, extracted, or
  stored, as `insert.text` masks text, with the same `redacted` warning.
- Roots are checked as `code index` checks them, and a root outside a git
  working tree raises `ValidationError` "code root 'DIR' is not in a git working
  tree". Git reads only `safe.directory`, `core.autocrlf`, and `core.eol` from
  your system and global config, with global precedence, so a repository's own
  setting wins. Diff drivers (`textconv`, external diffs) never run, nor do
  hooks, `core.fsmonitor`, signature programs (`gpg.program`), or filter
  drivers that the repository's or a submodule's config names, and git never
  fetches missing objects, so a partial clone reads only what it holds.
- `pull_request` takes a pull request the caller read from its host: `number`,
  `title`, and an optional `body`. It becomes the source `pullrequest:<number>`
  with the title and body as text, and its `PullRequest` entity links with
  `INCLUDES` to every commit the run read, so pass the pull request's range as
  `revisions` and a `limit` that covers all its commits. Each run replaces that source, so a commit it no longer includes
  is retired. SelfGraph never fetches from a pull request host.

The result is a sync result: each source's status (`added`, `updated`, or
`unchanged`) with its insert result, and the warnings. From the CLI, run
`selfgraph code commits [DIR...]` ([CLI](cli.md#code-commits)), and
`code hook install --commits` records the commits after each index.

## Endpoints

A route registered with a literal path gives an `Endpoint` and an `EXPOSES`
relation from its handler, whose evidence quotes the line that registers it:

| Language | Routes | Method |
|----------|--------|--------|
| Python | `@<router>.get`, `.post`, `.put`, `.patch`, `.delete`, or `.route` on a function, such as `@app.get("/items/{id}")` | the decorator name; `route` reads `methods=[...]` and is `GET` without it |
| JavaScript, TypeScript | `app.get("/p", handler)` and `router.get(...)`, and `post`, `put`, `patch`, `delete`, on `app`, `router`, or any name the file binds to a call of `express`, `express.Router`, or `Router` as imported from `"express"`, such as `const api = express.Router()`; also each of those verbs chained off `.route("/p")` on such a name, as in `app.route("/p").get(h).post(h)` | the method name |
| Java | `@GetMapping`, `@PostMapping`, `@PutMapping`, `@PatchMapping`, `@DeleteMapping`, `@RequestMapping` on a method, after the class's `@RequestMapping` path | the annotation; `@RequestMapping` reads `method = RequestMethod.X` |
| Go | `http.HandleFunc("/p", h)`, `mux.HandleFunc`, and `Handle` on any receiver | a `"GET /p"` pattern, or `.Methods("GET")` or `.Methods(http.MethodGet)` chained on the call |

The path comes from the first string literal, a JavaScript template literal
without `${...}`, or `value =` or `path =` in a Java annotation. A Java mapping
that lists its paths, such as `@GetMapping({"/", "/home"})`, gives a route for
each, and so does each path a class `@RequestMapping` lists. Parameters written
`:name`, `<name>`, `<int:name>`, or with a pattern as `{name:[0-9]+}` or
`{name:path}` become `{name}`, so `/users/:id`, `/users/<int:id>`, and
`/users/{id:[0-9]+}` all give `/users/{id}`. An Express router the same file
mounts with `app.use("/api", api)` serves its routes under that prefix, so
`api.get("/items", h)` gives `/api/items`. Middleware before the router, as in
`app.use("/api", auth, api)`, is skipped, a list of paths mounts it at each, a
router mounted on a router joins both prefixes, and a router mounted twice
serves each path. `app.use(api)` mounts it at the root. A first argument that
can only be a path, or a list of them, is read as the path: a string, a
template, a regular expression, a sum such as `base + "/v1"`, or a choice that
can give one, such as `flag ? "/a" : "/b"` or `BASE || "/api"`. Anything else
first, such as a name, a call, `new`, or `await`, as in `app.use(auth, api)`,
`app.use(express.json(), api)`, or `app.use([cors()], api)`, is read as
middleware, so the router is mounted at the root, even when the name holds a
path. A route that takes every method, such as `http.HandleFunc` without a
method or `@RequestMapping` without `method`, has the method `ANY`. Nothing is
guessed: a route whose path, methods, or prefix is not a plain literal, such as
an f-string, a template with `${...}`, or `methods=METHODS`, gives no endpoint.
A Java path without a leading `/` gets one, as the mapping annotations add it;
in other languages such a path is not a route. A Java mapping that sets no path,
such as `@PostMapping()` or `@GetMapping(produces = "application/json")`, serves
the class path, and a class `@RequestMapping` with no path, such as
`@RequestMapping(produces = "application/json")`, adds nothing to the paths of
its routes.

A literal `prefix` on the FastAPI `APIRouter` or `url_prefix` on the Flask
`Blueprint` a route is registered on starts its path, when the file that
registers the route creates the router: `@router.get("/{id}")` after
`router = APIRouter(prefix="/users")` is `GET /users/{id}`. A router created with
`**options` or `*args` and no `prefix` of its own may hold one, so its routes give no
endpoint. A prefix given where
a router is mounted, such as `include_router(router, prefix="/api")`, is not
read.

The handler is the decorated or annotated function. A handler passed by name,
such as `getUser` or `s.getItem`, resolves the way a call to that name would, and
`resolution` says how. An inline function, or a name that does not resolve,
leaves the declaration around the registration, or the file for top-level code,
as the one that exposes the endpoint. Routes in several files with the same
method and path share one endpoint.

A client call whose URL is a string literal links its caller to an endpoint with
`REQUESTS`:

| Language | Client calls | Method |
|----------|--------------|--------|
| JavaScript, TypeScript | `fetch("/p")`, `fetch("/p", { method: "POST" })`, `axios.get("/p")` and `post`, `put`, `patch`, `delete` | the `method` key, plain or quoted as in `{ "method": "POST" }`, and `GET` for `fetch` without one; unknown when the options are not an object literal, spread another object, have a computed key, or give `method` as shorthand or a non-literal |
| Python | `requests.get("/p")` and `httpx.get`, and `post`, `put`, `patch`, `delete` | the function name |
| Java | `RestTemplate` `getForObject`, `getForEntity`, `postForObject`, `postForEntity`, `postForLocation`, `patchForObject`, and `WebClient` `.get().uri("/p")` and the other methods | the method name |

An absolute URL matches on its path, and a query or fragment is dropped, so
`"https://api.example.com/users/7?full=1"` asks for `/users/7`. A path matches an
endpoint when it has as many segments and each one equals the template's or fills
a `{name}` parameter. When the call's method is known, the endpoint's must be the
same or `ANY`; when it is unknown, any method matches. The call is linked only
when exactly one endpoint in the graph matches, so `GET /users/me` with both
`/users/me` and `/users/{id}` declared, or a path served by two services under
different methods, stays unlinked. A template literal with `${...}`, a
concatenation, or a variable is never read as a URL.

## Table mappings

Table detection reads direct syntax declarations and literal names only. Both
SDKs recognize these conventions:

| Language | Declaration | Access surface |
|----------|-------------|----------------|
| Python | `__tablename__ = "accounts"` directly on a class | `Model.query.all`, `first`, `get`, `filter`, `filter_by`, `count` read; `update`, `delete` write |
| Python | `class Meta` with `db_table = "accounts"` directly inside a class | `Model.objects.all`, `get`, `filter`, `exclude`, `count`, `first` read; `create`, `update`, `get_or_create`, `update_or_create` write; typed instances' `save`, `delete` write |
| JavaScript, TypeScript, TSX | `static tableName = "accounts"` on a class | class `findAll`, `findOne`, `findByPk`, `count` read; `create`, `update`, `destroy` write |
| Ruby | `self.table_name = "accounts"` in a class body | class `find`, `find_by`, `where`, `all`, `count` read; `create`, `update`, `destroy`, `delete` write; typed instances' `save`, `delete`, `destroy` write |
| Java | `@Table(name = "accounts")`, or `@Entity` / `@Entity()` without a table annotation | mapping only; the latter uses the class name unchanged |
| C# | `[Table("accounts")]` on a class | mapping only |

A literal table name uses ASCII letters, digits, underscores and dots, starting
with a letter or underscore. Conflicting declarations, dynamic expressions,
getters and other conventions add nothing. Each model has its own table id,
so models in different files are not assumed to share a physical database.
A table name change keeps that model's table id stable.

Access edges require a function or method caller, an exact surface name and a
receiver settled by the existing scope, import and type resolver. Shadowed or
untyped receivers, unknown methods, chained query results and a surface replaced
by a declared method or a reassigned attribute remain unlinked. Every access retains its
`CALL_SITE`. Mapping and access edges carry evidence and participate in normal
source replacement and retirement. No database, query text, columns, joins,
foreign keys or migration files are analyzed.

Precision takes priority over recall. These conventions are separate from the
call-resolution benchmark below; no table-access accuracy percentage is claimed.

## Accuracy

[`benchmarks/code`](../benchmarks/code/README.md) compares the `CALLS` and
`CONSTRUCTS` edges with a reference resolver at each call site: Jedi for Python
and the TypeScript type checker for TypeScript and JavaScript. Measured on
2026-12-01, at each call whose target the reference finds inside the root:

| Root | Precision | Recall |
|------|-----------|--------|
| `src/selfgraph` | 100.0% | 99.7% |
| `typescript/src` | 100.0% | 95.4% |
| requests (`src/requests`) | 100.0% | 99.6% |
| ky | 100.0% | 96.6% |

Precision counts the calls both resolvers answer, and no root has a
disagreement. Counting every call SelfGraph links but the reference does not as
wrong gives 99.5%, 100.0%, 93.8%, and 100.0%; most of those are aliases the
reference does not follow. The calls left unresolved go through objects built at
run time, untyped parameters, or classes built by a function call. The
benchmark's README has the method and the commits measured.

## Ids

Ids follow the usual [id rules](resources.md#ids): they are canonical, so they are
lowercase with whitespace turned into `-`. An id does not depend on line numbers,
so moving a function within its file keeps its id. Two declarations that would
share an id, such as overloads or names that differ only in case, are told apart
in document order: the second gets `#2`, the third `#3`. A Python `@overload`
signature is numbered after the other declarations of its name, so the
implementation keeps the plain id. An id longer than 1000
bytes is cut and ends with `~` and a digest of the whole.

## Sources and evidence

Each file is a source whose id is its path relative to its root, with forward
slashes, written as a [replacement](inserting.md#replacing-a-source) of that
source. Every relation carries one evidence record per occurrence: the source id,
a quote of the declaration, import, or call (up to 2400 characters for a
declaration and 1200 for the others), and `start_offset` and `end_offset`, which
count characters in the file, so `text[start_offset:end_offset]` is the quote.

The result lists every file with its `status` (`added`, `updated`, `unchanged`,
or `removed`, see [Incremental runs](#incremental-runs)), `language`, `source_version`, `entities` and `relations`
counts, and `source_diff`. `notices` lists syntax errors, declarations skipped
because their name holds a control character, Python imports of an indexed
package that reach no indexed file, unreadable ignore files, and
nested `go.mod` and `Cargo.toml` files that resolution does not read,
`ignored` counts the paths the ignore rules excluded, `totals` counts the run
(`files` by status, `skipped`, the `entities` and `relations` the indexed files
state, and the relations `retired`), and `skipped` lists each file that was not
indexed with its `reason`:

| Skip reason | Meaning |
|-------------|---------|
| `unsupported` | No language claims the file's extension. |
| `generated` | A minified, generated, or declaration file: `*.min.js`, `*.d.ts`, `*.generated.ts` and their variants. |
| `not_selected` | The language is not in `languages`. |
| `no_grammar` | The language is recognized but has no grammar yet. |
| `grammar_missing` | The language's grammar package is not installed. |
| `too_large` | The file is larger than `file_bytes`. |
| `binary` | The file holds a NUL byte. |
| `not_utf8` | The file is not valid UTF-8. |
| `unreadable` | The file cannot be read. |
| `unparsable` | The parser could not read the file. |

## Incremental runs

Run `graph.code.index` again after an edit and only what changed is written:

- A file whose text and facts match its current source version is `unchanged`.
  It costs no write and its `source_diff` is null. Text is read as
  [`insert.text`](inserting.md#replacing-a-source) reads it, with LF line
  endings and no leading BOM, so a checkout that only changes line endings
  leaves every file `unchanged`, and lines and offsets count into that text.
- A changed file is `updated`: its source is replaced, so a declaration, import,
  or call it no longer holds is retired, and `source_diff` lists the relations
  added, kept, and retired.
- A file whose text is unchanged but whose resolved calls or imports changed,
  because a file it uses changed or was deleted, is `updated` too, and the edges
  it no longer states are retired.
- A new file is `added`.
- With `remove_missing` (the default), a file indexed before that this run did
  not index, because it was deleted, renamed, ignored, or skipped as
  `too_large`, `binary`, `not_utf8`, or `unparsable`, is
  `removed`: its source is retired like a replaced source with no facts. Its
  entities stay, but no current relation reaches them through it, and `search`,
  `retrieve`, and `entities.find` leave out one that nothing else still states.
- A file this run skipped as `not_selected`, `no_grammar`, `grammar_missing`, or
  `unreadable`, or any file under a directory that raised `unreadable_directory`,
  keeps what an earlier run indexed for it, since its text was not read.

Each file that retired relations adds one `fact_retired_by_source` warning that
counts them, such as `40 relations were retired: source util/text.py was
removed`, and its `source_diff.retired` lists their ids. `totals.retired` sums
them over the run.

A renamed file shows as `removed` under its old path and `added` under its new
one. Nothing is deleted, so [`diff`](retrieval.md#changes-between-known-times)
and `as_of` still show the old code. Pass `remove_missing=False` to index part of
a codebase, such as one folder, without retiring the rest.

From the command line, `selfgraph code index DIR --watch` indexes again each time
a file changes, including an ignore file above the root
([CLI](cli.md#code-index)), and `selfgraph code hook install`
writes git hooks that index again after each commit, merge, and checkout
([CLI](cli.md#code-hook-install)). The MCP `index_code` tool runs the same
index on local directories inside the server's working directory or, when the server is started with
`--allow-remote-code`, remote git URLs ([MCP](mcp.md#indexing-code)).

## Several roots

`roots` can name up to eight directories that form one graph, such as a service
and the library it uses. With more than one root, each path starts with its
root's directory name, as in `api/src/main.py`, so the roots need different names
and must not overlap.

## Limits and exclusions

| Limit | Default | When exceeded |
|-------|---------|---------------|
| `files` | 5000 | The run fails before any write. |
| `file_bytes` | 1 MiB | The file is skipped as `too_large`. |
| `total_bytes` | 50 MiB | The run fails before any write. |
| `entries` | 200,000 directory entries walked | The run fails before any write. |
| `entities` | 200,000 | The run fails before any write. |
| `relations` | 500,000 | The run fails before any write. |

Hidden files and folders, symbolic links, and Windows directory junctions are
never read. Dependency and build folders (`node_modules`, `vendor`, `dist`,
`build`, `coverage`, `venv`, `target`,
`release`, `__pycache__`) are skipped at any depth by default patterns that come
before every other rule, so a `!` pattern such as `!src/build/` keeps a source
folder that has one of these names. Paths matched by a `.gitignore` or
`.selfgraphignore` file in a root or below it, or by the `ignore` option, are not
read either: the last matching pattern wins, `!` keeps a path again, and a file
under an ignored directory cannot be kept again. When a root sits inside a git
repository, the ignore files in each directory from the repository root down to
the root's parent apply too, anchored where they sit, along with the repository's
`.git/info/exclude` and the global excludes file (`core.excludesFile`, else
`$XDG_CONFIG_HOME/git/ignore`, which defaults to `~/.config/git/ignore`), so
indexing a subfolder skips what indexing the repository root would skip. A root
that an ignore rule above it excludes indexes nothing and raises an
`ignored_root` notice. Patterns are matched without backtracking, so
a long line of `*` wildcards costs time linear in the path length.

## Grammars

Parsing uses [tree-sitter](https://tree-sitter.github.io/tree-sitter/) grammars.
Python loads each grammar's compiled wheel from PyPI; TypeScript loads the `.wasm`
file that the same grammar's npm package ships, through `web-tree-sitter`. Both
pin the same versions, so the two SDKs build the same trees and write the same
graph, which a conformance test checks on `tests/fixtures/code`.

| Language | PyPI | npm | Version |
|----------|------|-----|---------|
| runtime | `tree-sitter` 0.25.2 | `web-tree-sitter` 0.25.10 | |
| TypeScript, TSX | `tree-sitter-typescript` | `tree-sitter-typescript` | 0.23.2 |
| JavaScript | `tree-sitter-javascript` | `tree-sitter-javascript` | 0.25.0 |
| Python | `tree-sitter-python` | `tree-sitter-python` | 0.25.0 |
| Java | `tree-sitter-java` | `tree-sitter-java` | 0.23.5 |
| Go | `tree-sitter-go` | `tree-sitter-go` | 0.25.0 |
| Rust | `tree-sitter-rust` | `tree-sitter-rust` | 0.24.0 |
| C | `tree-sitter-c` | `tree-sitter-c` | 0.24.1 |
| C++ | `tree-sitter-cpp` | `tree-sitter-cpp` | 0.23.4 |
| C# | `tree-sitter-c-sharp` | `tree-sitter-c-sharp` | 0.24.0 |
| Kotlin | `tree-sitter-kotlin` | `@tree-sitter-grammars/tree-sitter-kotlin` | 1.1.0 |
| Ruby | `tree-sitter-ruby` | `tree-sitter-ruby` | 0.23.1 |
| PHP | `tree-sitter-php` | `tree-sitter-php` | 0.24.1 |
| Shell | `tree-sitter-bash` | `tree-sitter-bash` | 0.25.1 |
| Lua | `tree-sitter-lua` | `@tree-sitter-grammars/tree-sitter-lua` | 0.4.1 |
| Scala | `tree-sitter-scala` | `tree-sitter-scala` | 0.24.0 |
| Elixir | `tree-sitter-elixir` | `tree-sitter-elixir` | 0.3.5 |
| Solidity | `tree-sitter-solidity` | `tree-sitter-solidity` | 1.2.13 |
| Julia | `tree-sitter-julia` | `tree-sitter-julia` | 0.23.1 |

`tree-sitter-php` publishes wheels only, with no source distribution, so
`selfgraph[code]` installs only where a wheel exists for the platform.

### TypeScript install

Install `web-tree-sitter` and the grammar packages for your languages at the
versions above, for example:

```bash
npm install web-tree-sitter@0.25.10 tree-sitter-typescript@0.23.2 tree-sitter-javascript@0.25.0
```

A missing grammar package skips its files as `grammar_missing`. When no file is
parsed because of that, the result also carries a
[`grammar_missing`](errors.md#grammar_missing) warning with the install command.
Resolving
TypeScript and TSX also reads the scope queries the JavaScript grammar package
ships, so install `tree-sitter-javascript` alongside `tree-sitter-typescript`;
without it, TypeScript files are still indexed but fewer of their calls resolve.
Each grammar
package also carries a native Node binding that SelfGraph does not use. The
Elixir and Solidity packages declare the native `tree-sitter` package as a
required peer, which npm then tries to build. If it fails, add this to your
`package.json` so that peer resolves to `web-tree-sitter`:

```json
"overrides": { "tree-sitter": "npm:web-tree-sitter@0.25.10" }
```

## For contributors

The language tables live in `src/selfgraph/code/languages.json`, which the
Python package loads and the TypeScript build bundles. For each language it
names the grammar packages, the node types that declare something and the kind
each declares, the node types that are calls, how to read a module name out of
each import, and the `resolve` entry. Change a grammar version there, in
`pyproject.toml`, and in `typescript/package.json` together, and run the
conformance test.

A run has the same steps in both SDKs:

1. Walk the roots (`_files.py`, `files.ts`) and parse each file (`_parse.py`,
   `parse.ts`) into a `ProjectModel` (`_model.py`, `model.ts`): per file its
   declarations with their parent and owner type, its module references, its
   call sites with the callee as written and the caller, and the scopes and
   bindings its resolution queries capture. Python parses in a thread pool of up
   to four workers.
2. Give every file, declaration, module, and call site its id (`assign_ids` in
   `_facts.py`, `facts.ts`).
3. Call `resolve(project)` (`_resolve.py`, `resolve.ts`), which returns
   `ResolvedEdge`s: a source id, the two entity ids, a relation type, a span, a
   quote, and how it was resolved.
4. Turn each file and its edges into facts (`file_facts`) and write the files
   whose digest changed (`_index.py`, `index.ts`). An edge counts toward the
   digest of the file whose source id it names, so a file is written again when
   an edge it states changes.

Resolution is declarative. Each language's `resolve` entry lists the tree-sitter
queries it runs: a grammar package's own `locals.scm` or `tags.scm`, written
`"javascript/locals.scm"` and read from the installed package, and the
repository's queries in `src/selfgraph/code/queries/<name>.scm`, which both SDKs
load. The resolver reads these captures:

| Capture | Meaning |
|---------|---------|
| `@local.scope` | A node that opens a scope. |
| `@local.definition` | A name bound in the innermost scope, with `@local.type` for its declared type, `@local.elems` for the element type of a variadic parameter, and `@local.value` for the expression it holds. `.field` binds an attribute of the enclosing class, `.loop` an element of `@local.value`, `.enter` what a context manager yields. |
| `@local.bound` | A generic type parameter, with `@local.type` for a trait that bounds it. |
| `@local.package` | The package a file declares. |
| `@local.params` | A function's parameter list, with the function as `@local.owner`. |
| `@import.module` | An import's module, with `@import.prefix` for the path a nested import list sits under, `@import.name` for the member it imports, `@local.definition.import` or `@import.default` for the local name, `@import.star` for a wildcard, `@import.global` for a C# `global using`, and `@import.reexport` on a statement that re-exports. `@import.path` stands for `@import.module` when the path is the node's repeated `path` children. |
| `@local.base` | A base type of the enclosing class, or of `@local.owner`. The grammars' own `@reference.class`, `@reference.implementation`, and `@reference.interface` captures on nodes that are not calls count too. |
| `@local.return`, `@local.result` | A function's declared return type, with the function as `@local.owner`, and a returned expression. |
| `@export.default`, `@export.table` | The name a JavaScript module exports as default, and the table a Lua module returns. |

The rest of the entry is data: the receiver words (`self`, `super`), the callee
separators (`split`), whether a call without a receiver reaches the class's
members (`implicit`), whether methods see class-level names
(`private_class_scope`), the package scope (`package`) and whether it shares
top-level variables (`package_vars`), whether generic bounds and impls type
receivers (`traits`), whether a `let` shadows an earlier one (`shadows`),
whether bare names reach fields (`implicit_fields`), whether argument counts
pick overloads (`overloads`), whether extension functions resolve on receivers
(`extensions`), whether enclosing namespaces are visible (`enclosing`), whether
a class and an object of one name share members (`companions`), whether later
bases win (`linearized`), constructor members (`constructors`), the method
names [impact](#impact) treats as constructors (`initializers`) and whether a
method named after its class is one (`named_initializers`), and under `modules` how an import maps to
files: its `separator`, the `suffixes` to try, where to `search`, `relative`
dots, `directory` packages, `anchors` such as `crate`, a major `version` suffix
the local name skips, and the project `configs` it reads. Outside `resolve`, a
language's `arguments` names the argument list and trailing lambda nodes a call
counts, a call entry's `prefix` names the unary node a callee unwraps, `stubs`
names the decorators that mark a signature-only declaration, and
`branches` keeps only the first branch of each `#if` block. The resolver is one generic function per SDK over these captures and this
table, so a language gains resolution by adding queries and data. It must stay
deterministic and identical in both SDKs, and must never pick a target by a
name's spelling.

The tests are `tests/test_code*.py` and `typescript/test/code*.test.ts`, on the
sources in `tests/fixtures/code` and `tests/fixtures/code-resolve`. The `code`
and `code_resolve` conformance cases index those folders with both SDKs and
compare the graphs. Run the benchmark before and after a resolver change: it
should not add a disagreement, and the examples it prints show which calls to
look at.
