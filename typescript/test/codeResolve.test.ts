import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { LANGUAGES as TABLE } from "../src/code/languages.js";
import { available, parseFile } from "../src/code/parse.js";
import { KuzuStore, type Relation, type SelfGraph } from "../src/index.js";
import { freshGraphs, KUZU_SPEC, type StoreSpec, tempDir, tempKuzu } from "./helpers.js";

const RUST = fileURLToPath(new URL("../../tests/fixtures/code-rust", import.meta.url));
const SHADOWED = {
  "a.py":
    "def load(*args):\n    return args\n\n\ndef used():\n    return load()\n\n\ndef inner_import():\n    from json import load\n\n    return load()\n\n\ndef comprehension(xs):\n    return [load() for load in xs], {load: load(v) for load, v in xs}\n\n\ndef variadic(*load):\n    return load()\n\n\ndef keywords(**load):\n    return load()\n\n\ndef lambdas():\n    return lambda load: load()\n\n\ndef matched(v):\n    match v:\n        case [load, *_]:\n            return load()\n\n\ndef walrus(xs):\n    ys = [(load := x) for x in xs]\n    return load()\n\n\ndef nested(xs):\n    ys = [{(load := x) for x in row} for row in xs]\n    return load()\n\n\ndef in_lambda(xs):\n    pick = lambda: [(load := x) for x in xs]\n    return load()\n",
  "b.ts":
    "export function save() {}\nexport function used() {\n  save();\n}\nexport function props({ save }: any) {\n  save();\n}\nexport function rest(...save: any[]) {\n  save();\n}\nexport const single = save => save();\nexport function* yielded(save: any) {\n  save();\n}\nexport function caught() {\n  try {\n  } catch (save) {\n    save();\n  }\n  save();\n}\n",
  "c.go":
    "package c\n\nfunc load() {}\n\nfunc used() { load() }\n\nfunc picked(v any) {\n\tswitch load := v.(type) {\n\tcase func():\n\t\tload()\n\t}\n}\n\nfunc received(c chan func()) {\n\tselect {\n\tcase load := <-c:\n\t\tload()\n\t}\n}\n\ntype Worker struct{}\n\nfunc (w Worker) Run() {}\n\nfunc assigned(c chan Worker) {\n\tvar w Worker\n\tselect {\n\tcase w = <-c:\n\t\tw.Run()\n\t}\n}\n",
  "d.rs":
    "fn load() {}\nfn used() { load(); }\nfn some(f: X) { if let Some(load) = f { load(); } }\nfn each(f: X) { while let Some(load) = f { load(); } }\nfn arm(f: X) { match f { Some(load) => load(), _ => {} } }\nfn closure() { let z = |load| load(); }\n",
};

const JAVA =
  "class Base {\n  void ping() {}\n}\n\nclass Box extends Base {\n  void a() {\n    b();\n    ping();\n  }\n\n  void b() {}\n}\n";

const SUPER =
  "class A {\n  hi(): number {\n    return 1;\n  }\n}\n\nclass B extends A {\n  constructor() {\n    super();\n  }\n\n" +
  "  hi(): number {\n    return super.hi() + this.hi();\n  }\n}\n";
const HERITAGE =
  "interface Store {\n  open(): void;\n  close(): void;\n}\n\nclass Base {\n  open(): void {}\n}\n\n" +
  "class Disk extends Base implements Store {\n  open(): void {\n    super.open();\n  }\n\n" +
  "  close(): void {\n    super.close();\n  }\n}\n\nclass Memory implements Store {\n  constructor() {\n" +
  "    super();\n  }\n\n  open(): void {}\n\n  close(): void {}\n}\n";
const STATIC_MEMBER =
  'class Base {\n  static run(): string {\n    return "base";\n  }\n}\n\n' +
  'class Worker extends Base {\n  run(): string {\n    return "worker";\n  }\n}\n\n' +
  "export function use(): string {\n  const callback = Worker.run;\n  return callback();\n}\n";

const SELF_COPY =
  "function helper(): void {}\n\n" +
  "export function use(): void {\n  let callback = helper;\n  callback = callback;\n  callback();\n}\n";

const ONE_DEFINITION = [
  [
    "ruby",
    "rb",
    "class Helper\nend\n",
    "def run\n  Helper.new\nend\n",
    "CONSTRUCTS method:one/b.rb:run class:one/a.rb:helper",
  ],
  [
    "c",
    "c",
    "int helper(void) { return 1; }\nstatic int hidden(void) { return 2; }\n",
    "int run(void) { return helper() + hidden(); }\n",
    "CALLS function:one/b.c:run function:one/a.c:helper",
  ],
  [
    "cpp",
    "cpp",
    "int helper() { return 1; }\nstatic int hidden() { return 2; }\n",
    "int run() { return helper() + hidden(); }\n",
    "CALLS function:one/b.cpp:run function:one/a.cpp:helper",
  ],
  [
    "php",
    "php",
    "<?php\nfunction helper() { return 1; }\n",
    "<?php\nfunction run() { return helper(); }\n",
    "CALLS function:one/b.php:run function:one/a.php:helper",
  ],
] as const;
const LUA =
  "local M = {}\n\nfunction M.helper()\n  return 1\nend\n\nfunction M.twice()\n  return M.helper() * 2\nend\n\n" +
  "function M:size()\n  return 2\nend\n\nreturn M\n";

/**
 * List a graph's current relations.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<Relation[]>): the relations.
 */
async function relations(g: SelfGraph): Promise<Relation[]> {
  const out: Relation[] = [];
  for await (const r of g.relations.iterate()) out.push(r);
  return out;
}

/**
 * List a graph's resolved relations as "TYPE from to resolution" lines.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<string[]>): the lines.
 */
async function resolved(g: SelfGraph): Promise<string[]> {
  return (await relations(g))
    .filter((r) => "resolution" in r.properties)
    .map((r) => [r.type, r.from_entity, r.to_entity, r.properties.resolution].join(" "));
}

/**
 * A Kuzu spec on a database of its own, so one block's graphs do not fill the buffer pool of the next.
 *
 * @return (StoreSpec): the spec, with the database closed and removed after the block.
 */
function ownKuzu(): StoreSpec {
  const path = tempKuzu("sg-code-resolve-");
  return { ...KUZU_SPEC, make: () => new KuzuStore(path, { buffer_pool_size: 128 << 20 }) };
}

describe.skipIf(!available("go"))("Go call resolution", () => {
  const open = freshGraphs(ownKuzu(), "code_go");

  it.skipIf(!available("go"))("links calls through a Go alias to the methods of the type it stands for", async () => {
    const root = tempDir("sg-code-go-alias-");
    const files = {
      "go.mod": "module ex.com/x\n\ngo 1.21\n",
      "a/a.go":
        "package a\n\ntype Inner struct{}\nfunc (Inner) Ping() {}\n" +
        "type Server struct{ in Inner }\nfunc (s *Server) Run() {}\ntype A = Server\n" +
        "type P = *Server\ntype AA = A\ntype D Server\ntype AD = D\nfunc (D) Own() {}\n" +
        "func (a *A) Via() {}\ntype Holder struct{ s A }\ntype Emb struct{ P }\n" +
        "func made() A { return A{} }\n" +
        "func use(a A, p P, aa *AA, h Holder, e Emb, ad AD, d D, s Server) {\n\ta.Run()\n" +
        "\tp.Run()\n\taa.Run()\n\th.s.Run()\n\te.Run()\n\tmade().Run()\n\ta.in.Ping()\n\tvar v A\n" +
        "\tv.Run()\n\tw := &A{}\n\tw.Run()\n\tad.Own()\n\ts.Via()\n\td.Run()\n\tad.Run()\n\td.in.Ping()\n}\n",
      "b/b.go":
        'package b\n\nimport q "ex.com/x/a"\ntype L = q.A\nfunc use(a q.A, l L) {\n\ta.Run()\n' + "\tl.Run()\n}\n",
      "c/c.go":
        'package c\n\nimport q "ex.com/x/a"\n\ntype Base struct{ deep q.Inner }\nfunc (*Base) Stop() {}\nfunc (*Base) Halt() {}\n' +
        "type Wrap struct{ *Base; in q.Inner; Halt func() }\nfunc (Wrap) Mine() {}\n" +
        "type W Wrap\ntype WW W\ntype Ref *Wrap\ntype Box struct{ W }\ntype Loop Again\ntype Again Loop\n" +
        "func use(w W, ww WW, r Ref, b Box, p *WW, l Loop) {\n\tw.in.Ping()\n\tww.in.Ping()\n\tr.in.Ping()\n" +
        "\tb.in.Ping()\n\tp.in.Ping()\n\tw.deep.Ping()\n\tw.Stop()\n\tww.Stop()\n\tb.Stop()\n\tp.Stop()\n" +
        "\tw.Halt()\n\tw.Mine()\n\tl.in.Ping()\n}\n",
    };
    for (const dir of ["a", "b", "c"]) mkdirSync(join(root, dir));
    for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
    const g = open();
    await g.code.index(root);
    const calls = (await relations(g)).filter((r) => r.type === "CALLS");
    const lines = calls.map((r) => `${r.from_entity} ${r.to_entity} ${r.properties.lines}`).sort();
    expect(lines).toEqual([
      "function:a/a.go:use function:a/a.go:made 23",
      "function:a/a.go:use method:a/a.go:a.via 30",
      "function:a/a.go:use method:a/a.go:d.own 29",
      "function:a/a.go:use method:a/a.go:inner.ping 24,33",
      "function:a/a.go:use method:a/a.go:server.run 18,19,20,21,22,23,26,28",
      "function:b/b.go:use method:a/a.go:server.run 6,7",
      "function:c/c.go:use method:a/a.go:inner.ping 17,18,19,20,21,22",
      "function:c/c.go:use method:c/c.go:base.stop 23,24,25,26",
    ]);
  });
});

describe.skipIf(!available("rust"))("Rust call resolution", () => {
  const open = freshGraphs(ownKuzu(), "code_rust");

  it("joins module paths with a slash for a language with anchors and no separator", async () => {
    const modules = TABLE.get("rust")!.resolve!.modules!;
    const separator = modules.separator;
    delete modules.separator;
    try {
      const text = "use crate::{inner::{helper}};\n";
      const model = await parseFile({ root: 0, path: "src/lib.rs", source_id: "src/lib.rs", language: "rust", text });
      expect(model.bindings.map((b) => b.value)).toEqual(["crate/inner#helper"]);
      const g = open();
      await g.code.index(RUST);
      expect(await resolved(g)).toContain("CALLS function:src/lib.rs:small.add function:src/lib.rs:helper import");
    } finally {
      modules.separator = separator;
    }
  });
});

describe.skipIf(!available("cpp") || !available("c"))("C++ call resolution", () => {
  const open = freshGraphs(ownKuzu(), "code_cpp");

  const roots = tempDir("sg-code-cpp-headers-");

  it("reads a header as C++ only beside C++ sources", async () => {
    for (const name of ["c", "cpp"]) {
      mkdirSync(join(roots, name));
      writeFileSync(join(roots, name, "api.h"), "namespace api {\nclass Box {};\n}\n");
    }
    writeFileSync(join(roots, "c", "main.c"), "int main(void) { return 0; }\n");
    writeFileSync(join(roots, "cpp", "main.cc"), "int main() { return 0; }\n");
    const g = open();
    const result = await g.code.index([join(roots, "c"), join(roots, "cpp")]);
    const headers = result.files.filter((f) => f.path.endsWith(".h")).map((f) => [f.path, f.language]);
    expect(Object.fromEntries(headers)).toEqual({ "c/api.h": "c", "cpp/api.h": "cpp" });
  });

  it("skips a declaration whose name holds a control character, with a notice", async () => {
    const text = "void A\x01::f() {}\nvoid g() {}\n";
    const model = await parseFile({ root: 0, path: "a.cpp", source_id: "a.cpp", language: "cpp", text });
    expect(model.declarations.map((d) => d.qualified)).toEqual(["g"]);
    expect(model.notices.map((n) => [n.code, n.line])).toContainEqual(["invalid_name", 1]);
  });
});

describe.skipIf(!available("python") || !available("typescript"))("code call resolution in scope", () => {
  const open = freshGraphs(ownKuzu(), "code_scope");

  const inline = tempDir("sg-code-members-");
  const heritage = tempDir("sg-code-super-");

  const single = tempDir("sg-code-one-");
  const configs = tempDir("sg-code-configs-");
  const statics = tempDir("sg-code-static-");

  const selfcopy = tempDir("sg-code-self-copy-");

  it.skipIf(!ONE_DEFINITION.every(([language]) => available(language)))(
    "resolves a top-level name across its root only when one file defines it",
    async () => {
      for (const [language, ext, definition, caller, edge] of ONE_DEFINITION) {
        const files = {
          "one/a": definition,
          "one/b": caller,
          "two/a": definition,
          "two/c": definition,
          "two/b": caller,
        };
        for (const [name, text] of Object.entries({ ...files, "app/b": caller })) {
          mkdirSync(join(single, language, name, ".."), { recursive: true });
          writeFileSync(join(single, language, `${name}.${ext}`), text);
        }
        const g = open();
        await g.code.index(["one", "two", "app"].map((root) => join(single, language, root)));
        expect(await resolved(g)).toEqual([`${edge} scope`]);
      }
    },
  );

  it.skipIf(!available("lua"))("resolves package names, tsconfig paths, and Lua tables across files", async () => {
    const [lib, app] = [join(configs, "lib"), join(configs, "app")];
    mkdirSync(join(lib, "src"), { recursive: true });
    mkdirSync(join(app, "ui"), { recursive: true });
    writeFileSync(
      join(lib, "package.json"),
      '{"name": "@acme/web", "main": "dist/index.js", "source": "src/index.ts"}',
    );
    writeFileSync(join(lib, "src", "index.ts"), "export function render(): number {\n  return 1;\n}\n");
    writeFileSync(
      join(app, "tsconfig.json"),
      '{\n  // aliases\n  "compilerOptions": {"paths": {"@ui/*": ["ui/*"]},},\n}\n',
    );
    writeFileSync(join(app, "ui", "button.ts"), "export function press(): number {\n  return 2;\n}\n");
    writeFileSync(
      join(app, "view.ts"),
      'import { render } from "@acme/web";\nimport { press } from "@ui/button";\n\n' +
        "export const view = () => render() + press();\n",
    );
    writeFileSync(join(app, "util.lua"), LUA);
    writeFileSync(join(app, "main.lua"), 'local util = require("util")\n\nreturn util.helper() + util.size()\n');
    const g = open();
    await g.code.index([app, lib]);
    expect(await resolved(g)).toEqual(
      expect.arrayContaining([
        "CALLS function:app/view.ts:view function:lib/src/index.ts:render import",
        "CALLS function:app/view.ts:view function:app/ui/button.ts:press import",
        "CALLS function:app/util.lua:m.twice function:app/util.lua:m.helper scope",
        "CALLS file:app/main.lua function:app/util.lua:m.helper import",
        "CALLS file:app/main.lua function:app/util.lua:m:size import",
      ]),
    );
  });

  it("skips a same-named sibling for a stdlib import and calls a bare decorator", async () => {
    const stdlib = tempDir("sg-code-stdlib-");
    const files: Record<string, string> = {
      "pk/__init__.py": "",
      "pk/json.py": "def dumps(x):\n    return x\n",
      "pk/imp.py": "def reload(x):\n    return x\n",
      "pk/helpers.py": "def dumps(x):\n    return x\n",
      "pk/a.py":
        "import json\nimport imp\nimport helpers\n\n\ndef only_stdlib():\n    return json.dumps({}), helpers.dumps(1)\n",
      "decorators.py": "def logged(f):\n    return f\n\n\ndef deco_arg(n):\n    return n\n",
      "tasks.py":
        "from decorators import logged, deco_arg\n\n\n@logged\ndef task():\n    return 1\n\n\n" +
        "@deco_arg(3)\ndef task2():\n    return 2\n",
    };
    mkdirSync(join(stdlib, "pk"), { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(stdlib, name), text);
    const g = open();
    await g.code.index(stdlib);
    expect((await resolved(g)).sort()).toEqual([
      "CALLS file:tasks.py function:decorators.py:deco_arg import",
      "CALLS file:tasks.py function:decorators.py:logged import",
      "CALLS function:pk/a.py:only_stdlib function:pk/helpers.py:dumps import",
      "IMPORTS file:pk/a.py file:pk/helpers.py path",
      "IMPORTS file:tasks.py file:decorators.py path",
    ]);
  });

  it("reaches a src layout package from tests under one module id", async () => {
    const root = tempDir("sg-code-src-layout-");
    const files: Record<string, string> = {
      "src/pkg/__init__.py": "from .core import helper\n",
      "src/pkg/core.py": "def helper(x):\n    return x\n",
      "src/pkg/api.py": "from pkg.core import helper\n\n\ndef run(x):\n    return helper(x)\n",
      "tests/test_core.py": "from pkg.core import helper\n\n\ndef test_helper():\n    helper(1)\n",
      "tests/test_pkg.py": "import pkg\n\n\ndef test_reexport():\n    pkg.helper(1)\n",
      "tests/test_mod.py": "import pkg.core\n\n\ndef test_module_attr():\n    pkg.core.helper(1)\n",
      "tests/test_api.py": "from pkg.api import run\n\n\ndef test_run():\n    run(1)\n",
      "tools/extra/__init__.py": "def f():\n    return 1\n",
      "tests/test_extra.py": "import extra\n\n\ndef test_f():\n    extra.f()\n",
      "src/pkg/plugins/__init__.py": "",
      "tests/test_plugins.py": "import plugins.web\n",
      "src/acme/api/__init__.py": "from .models import X\n",
      "src/acme/api/models.py": "X = 1\n",
      "src/beta/api/__init__.py": "from .models import Y\n",
      "src/beta/api/models.py": "Y = 1\n",
      "typings/requests/__init__.pyi": "def get(url: str) -> str: ...\n",
      "tests/test_http.py": "import requests\nfrom requests.auth import HTTPBasicAuth\n",
    };
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(root, name, ".."), { recursive: true });
      writeFileSync(join(root, name), text);
    }
    const g = open();
    const result = await g.code.index(root);
    const reached = (await g.code.impact("function:src/pkg/core.py:helper")).reached.map((r) => r.entity.id);
    expect(reached.sort()).toEqual([
      "function:src/pkg/api.py:run",
      "function:tests/test_api.py:test_run",
      "function:tests/test_core.py:test_helper",
      "function:tests/test_mod.py:test_module_attr",
      "function:tests/test_pkg.py:test_reexport",
    ]);
    const modules = (await g.entities.list({ limit: 500 })).items.filter((e) => e.type === "Module").map((e) => e.id);
    expect(modules.sort()).toEqual([
      "module:python:extra",
      "module:python:pkg",
      "module:python:pkg.api",
      "module:python:pkg.core",
      "module:python:plugins.web",
      "module:python:requests",
      "module:python:requests.auth",
      "module:python:src/acme/api/models",
      "module:python:src/beta/api/models",
    ]);
    expect(result.notices.map((n) => [n.path, n.line, n.code])).toEqual([
      ["tests/test_extra.py", 1, "unresolved_import"],
    ]);
  });

  it("keeps the plain id and the calls on an overload implementation", async () => {
    const root = tempDir("sg-code-overloads-");
    writeFileSync(
      join(root, "m.py"),
      "from typing import overload\n\n\nclass C:\n    @overload\n    def m(self, x: int) -> int: ...\n" +
        "    @overload\n    def m(self, x: str) -> str: ...\n    def m(self, x):\n        return x\n\n\n" +
        "def use():\n    return C().m(1)\n\n\n@overload\ndef f(x: int) -> int: ...\n@overload\ndef f(x: str) -> str: ...\n" +
        "def f(x):\n    return x\n\n\ndef call():\n    return f(1)\n",
    );
    writeFileSync(join(root, "b.py"), "from m import f\n\n\ndef far():\n    return f(1)\n");
    const g = open();
    await g.code.index(root);
    expect((await g.entities.get("method:m.py:c.m"))?.properties.signature).toBe("def m(self, x):");
    const reached = (await g.code.impact("method:m.py:c.m")).reached.map((r) => r.entity.id);
    expect(reached).toEqual(["function:m.py:use"]);
    const callers = (await g.code.impact("function:m.py:f")).reached.map((r) => r.entity.id);
    expect(callers.sort()).toEqual(["function:b.py:far", "function:m.py:call"]);
  });

  it("indexes star import cycles and a field set from its own method", async () => {
    const cycles = tempDir("sg-code-cycles-");
    const files = {
      "app.py": "from pkg import helper\n\n\ndef run():\n    return helper()\n",
      "client.py":
        "class Client:\n    def __init__(self):\n        self.token = self.token()\n\n" +
        "    def login(self):\n        return self.token()\n",
      "pkg/__init__.py": "from .api import *\nfrom .util import *\n",
      "pkg/api.py": "from . import helper, util\n\n\ndef get():\n    return helper(), util.helper()\n",
      "pkg/util.py": "def helper():\n    return 1\n",
      "a.ts": 'export * from "./b";\nexport function one() {}\n',
      "b.ts": 'export * from "./a";\nexport function two() {}\n',
      "c.ts": 'import { missing, one } from "./b";\nexport function use() {\n  missing();\n  one();\n}\n',
    };
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(cycles, name)), { recursive: true });
      writeFileSync(join(cycles, name), text);
    }
    const g = open();
    await g.code.index(cycles);
    expect((await resolved(g)).filter((edge) => edge.startsWith("CALLS")).sort()).toEqual([
      "CALLS function:app.py:run function:pkg/util.py:helper import",
      "CALLS function:c.ts:use function:a.ts:one import",
      "CALLS function:pkg/api.py:get function:pkg/util.py:helper import",
    ]);
  });

  it("resolves a static member access to the static definition, not a subclass instance", async () => {
    writeFileSync(join(statics, "m.ts"), STATIC_MEMBER);
    const g = open();
    await g.code.index(statics);
    expect((await resolved(g)).sort()).toEqual([
      "CALLS function:m.ts:use method:m.ts:base.run scope",
      "EXTENDS class:m.ts:worker class:m.ts:base scope",
      "REFERENCES function:m.ts:use method:m.ts:base.run scope",
    ]);
  });

  it("preserves a variable's known binding across a self-copy", async () => {
    writeFileSync(join(selfcopy, "m.ts"), SELF_COPY);
    const g = open();
    await g.code.index(selfcopy);
    expect((await resolved(g)).sort()).toEqual([
      "CALLS function:m.ts:use function:m.ts:helper scope",
      "REFERENCES function:m.ts:use function:m.ts:helper scope",
    ]);
  });

  it("follows a re-exported default from a default import", async () => {
    const defaults = tempDir("sg-code-default-");
    const files = {
      "Button.ts": "export default function Button() {}\nexport class Panel {}\n",
      "index.ts": 'export { default } from "./Button";\n',
      "star.ts": 'export * from "./Button";\n',
      "named.ts": 'export { Panel as default } from "./Button";\n',
      "local.ts": "function make() {}\nexport { make as default };\n",
      "use.ts":
        'import Button from "./index";\nimport Panel from "./named";\nimport make from "./local";\n' +
        'import Missing from "./star";\n' +
        "export function use() {\n  Button();\n  make();\n  Missing();\n  return new Panel();\n}\n",
      "enc.py": "def default(value):\n    return value\n",
      "use.py": "from enc import default\n\n\ndef dump():\n    return default(1)\n",
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(defaults, name), text);
    const g = open();
    await g.code.index(defaults);
    expect((await resolved(g)).filter((edge) => edge.startsWith("C")).sort()).toEqual([
      "CALLS function:use.py:dump function:enc.py:default import",
      "CALLS function:use.ts:use function:button.ts:button import",
      "CALLS function:use.ts:use function:local.ts:make import",
      "CONSTRUCTS function:use.ts:use class:button.ts:panel import",
    ]);
  });

  it("links the callers of CommonJS exports and JSX elements", async () => {
    const root = tempDir("sg-code-commonjs-");
    const files = {
      "lib.js":
        "exports.load = function () {\n  return 1;\n};\nmodule.exports.save = () => 2;\n" +
        "module.exports = { bar: () => 3, size: 4 };\nother.skip = () => 5;\n",
      "use.js":
        "const m = require('./lib');\nconst { bar } = require('./lib');\n" +
        "function main() {\n  return m.load() + m.save() + bar();\n}\n",
      "widget.tsx": "export function Widget() {\n  return <b />;\n}\n",
      "app.jsx": "import { Widget } from './widget';\nexport function App() {\n  return <div><Widget /></div>;\n}\n",
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
    const g = open();
    await g.code.index(root);
    expect((await resolved(g)).filter((edge) => edge.startsWith("CALLS")).sort()).toEqual([
      "CALLS function:app.jsx:app function:widget.tsx:widget import",
      "CALLS function:use.js:main function:lib.js:bar import",
      "CALLS function:use.js:main function:lib.js:load import",
      "CALLS function:use.js:main function:lib.js:save import",
    ]);
    const rows = await relations(g);
    const sites = rows.filter((r) => r.type === "CALL_SITE").map((r) => r.to_entity);
    expect(sites.filter((id) => id === "callsite:widget.tsx:b" || id === "callsite:app.jsx:div")).toEqual([]);
    expect(rows.filter((r) => r.type === "CONTAINS" && r.to_entity.endsWith(":skip"))).toEqual([]);
    const reached = (await g.code.impact("function:widget.tsx:widget")).reached.map((hit) => hit.entity.id);
    expect(reached).toEqual(["function:app.jsx:app"]);
  });

  it("binds no local name for a CommonJS export and links JSX members in any case", async () => {
    const root = tempDir("sg-code-commonjs-scope-");
    const files = {
      "inner.js": "exports.load = () => 1;\nexports.again = () => 2;\n",
      "lib.js":
        "const { load, again } = require('./inner');\nexports.load = () => load();\n" +
        "exports.again = function again() {\n  return again();\n};\n" +
        "module.exports = exports = { 'quoted': function* () { yield load(); }, plain: () => 1 };\n" +
        "exports.twice = () => 1;\nexports.twice = () => 2;\nfunction local() {\n  return plain();\n}\n" +
        "function twice() {}\n",
      "use.js": "const m = require('./lib');\nfunction main() {\n  return m.load() + m.quoted() + m.twice();\n}\n",
      "ui.tsx": "export function button() {\n  return <b />;\n}\nexport class Form {\n  submit() {}\n}\n",
      "app.tsx":
        "import * as UI from './ui';\nimport { button, Form } from './ui';\n" +
        "export function App() {\n  const form = <Form />;\n  form.submit();\n  return <UI.button />;\n}\n" +
        "export function Plain() {\n  return <button />;\n}\n",
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
    const g = open();
    await g.code.index(root);
    expect((await resolved(g)).filter((edge) => /^(CALLS|CONSTRUCTS) /.test(edge)).sort()).toEqual([
      "CALLS function:app.tsx:app function:ui.tsx:button import",
      "CALLS function:lib.js:load function:inner.js:load import",
      "CALLS function:lib.js:quoted function:inner.js:load import",
      "CALLS function:use.js:main function:lib.js:load import",
      "CALLS function:use.js:main function:lib.js:quoted import",
      "CONSTRUCTS function:app.tsx:app class:ui.tsx:form import",
    ]);
    const twice = (await g.entities.get("function:lib.js:twice"))?.properties.signature;
    expect(twice).toBe("function twice() {}");
  });

  it("follows class bases for super calls and never the interfaces a class implements", async () => {
    writeFileSync(join(heritage, "store.ts"), HERITAGE);
    const g = open();
    await g.code.index(heritage);
    const rows = await relations(g);
    const resolved = rows
      .filter((r) => "resolution" in r.properties)
      .map((r) => [r.type, r.from_entity, r.to_entity, r.properties.resolution].join(" "));
    expect(resolved.sort()).toEqual([
      "CALLS method:store.ts:disk.open method:store.ts:base.open member",
      "EXTENDS class:store.ts:disk class:store.ts:base scope",
      "IMPLEMENTS class:store.ts:disk interface:store.ts:store scope",
      "IMPLEMENTS class:store.ts:memory interface:store.ts:store scope",
    ]);
    const sites = rows.filter((r) => r.type === "CALL_SITE").map((r) => `${r.from_entity} ${r.to_entity}`);
    expect(sites.sort()).toEqual([
      "method:store.ts:disk.close callsite:store.ts:super.close",
      "method:store.ts:disk.open callsite:store.ts:super.open",
      "method:store.ts:memory.constructor callsite:store.ts:super",
    ]);
  });

  it.skipIf(!available("java"))("resolves implicit members and super calls through the enclosing class", async () => {
    writeFileSync(join(inline, "Box.java"), JAVA);
    writeFileSync(join(inline, "sup.ts"), SUPER);
    const g = open();
    await g.code.index(inline);
    const resolved = (await relations(g))
      .filter((r) => "resolution" in r.properties)
      .map((r) => [r.type, r.from_entity, r.to_entity, r.properties.resolution].join(" "));
    expect(resolved.sort()).toEqual([
      "CALLS method:box.java:box.a method:box.java:base.ping member",
      "CALLS method:box.java:box.a method:box.java:box.b member",
      "CALLS method:sup.ts:b.hi method:sup.ts:a.hi member",
      "CALLS method:sup.ts:b.hi method:sup.ts:b.hi member",
      "CONSTRUCTS method:sup.ts:b.constructor class:sup.ts:a member",
      "EXTENDS class:box.java:box class:box.java:base scope",
      "EXTENDS class:sup.ts:b class:sup.ts:a scope",
    ]);
  });

  it("keeps calls on a local name that hides a function as call sites", async () => {
    const shadowed = tempDir("sg-code-shadowed-");
    for (const [name, text] of Object.entries(SHADOWED)) writeFileSync(join(shadowed, name), text);
    const g = open();
    await g.code.index(shadowed);
    expect((await resolved(g)).sort()).toEqual([
      "CALLS function:a.py:in_lambda function:a.py:load scope",
      "CALLS function:a.py:used function:a.py:load scope",
      "CALLS function:b.ts:caught function:b.ts:save scope",
      "CALLS function:b.ts:used function:b.ts:save scope",
      "CALLS function:c.go:assigned method:c.go:worker.run member",
      "CALLS function:c.go:used function:c.go:load scope",
      "CALLS function:d.rs:used function:d.rs:load scope",
    ]);
    for (const rebound of ["if router := make():", "if [(router := r) for r in made]:"]) {
      const text = `router = APIRouter(prefix="/a")\n${rebound}\n    @router.get("/b")\n    def b(): ...\n`;
      const model = await parseFile({ root: 0, path: "r.py", source_id: "r.py", language: "python", text });
      expect(model.routes.map((r) => r.path)).toEqual(["/b"]);
    }
  });
});
