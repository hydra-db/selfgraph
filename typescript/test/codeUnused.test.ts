import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { available } from "../src/code/parse.js";
import { DEFAULT_SETTINGS, type EndpointsResult, type UnusedResult } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir, tempKuzu, uniqueNs } from "./helpers.js";

const APP = fileURLToPath(new URL("../../tests/fixtures/code-unused", import.meta.url));
const DEAD = "function:app.py:_dead";
const ADD = "function:app.py:add_user";
const GET = "function:app.py:get_user";
const DROP = "method:store.py:store._drop";
const LOAD = "function:store.py:load";
const ENDPOINTS = [
  ["endpoint:get-/users/{id}", GET, 1],
  ["endpoint:post-/users", ADD, 2],
];
const PYTHON = available("python");

const ids = (result: UnusedResult) => result.unused.map((u) => u.entity.id);
const reached = (result: EndpointsResult) => result.endpoints.map((e) => [e.endpoint.id, e.handler.id, e.distance]);

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "unused");
  it.runIf(PYTHON)("hides no unresolved call behind a resolved one of another name on its line", async () => {
    const root = tempDir("sg-unused-alias-");
    writeFileSync(join(root, "a.py"), "from b import save as alias\n\n\ndef go(o):\n    alias(); o.save(); o.save()\n");
    writeFileSync(join(root, "b.py"), "def save():\n    pass\n\n\nclass Store:\n    def save(self):\n        pass\n");
    const g = open();
    await g.code.index(root);
    expect((await g.code.unused()).unused.map((u) => [u.entity.id, u.unresolved_calls])).toEqual([
      ["function:a.py:go", 0],
      ["method:b.py:store.save", 2],
    ]);
    writeFileSync(join(root, "a.py"), "from b import Store\n\n\ndef go(o: Store):\n    o.save(); o.save()\n");
    await g.code.index(root);
    expect((await g.code.unused()).unused.map((u) => [u.entity.id, u.unresolved_calls])).toEqual([
      ["function:a.py:go", 0],
      ["function:b.py:save", 0],
    ]);
  });
}

describe.runIf(PYTHON)("code unused and endpoints from the CLI and MCP", () => {
  beforeAll(buildCli);
  afterAll(close);

  it("prints both as JSON", () => {
    const kuzu = ["--store", "kuzu", "--uri", join(tempDir("sg-unused-"), "cli.kuzu"), "--namespace", "unused"];
    const cli = (...args: string[]) => runCli([...kuzu, "code", ...args]).out;
    cli("index", APP, "--language", "python");
    const unused = cli("unused", "--skip-handlers", "--skip-tests", "--skip-exported", "--limit", "1") as UnusedResult;
    expect([ids(unused), unused.truncated]).toEqual([[DEAD], true]);
    const found = cli("endpoints", LOAD, "--limit", "1") as EndpointsResult;
    expect([reached(found), found.truncated]).toEqual([ENDPOINTS.slice(0, 1), true]);
  });

  it("serves both tools", async () => {
    const uri = tempKuzu("sg-unused-mcp-");
    const namespace = uniqueNs("u");
    runCli(["--store", "kuzu", "--uri", uri, "--namespace", namespace, "code", "index", APP, "--language", "python"]);
    await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace, tools: "all" });
    const unused = await callTool("code_unused", { skip_exported: true });
    expect(ids(unused.result as UnusedResult)).toEqual([DEAD, DROP]);
    const found = await callTool("code_endpoints", { entity_id: GET });
    expect(reached(found.result as EndpointsResult)).toEqual([["endpoint:get-/users/{id}", GET, 0]]);
  });
});

await forEachStore("code unused", suite);
