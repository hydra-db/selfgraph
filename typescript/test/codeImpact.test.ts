import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { available } from "../src/code/parse.js";
import { DEFAULT_SETTINGS, type ImpactResult, NotFoundError, type SelfGraph, ValidationError } from "../src/index.js";
import { comparePy } from "../src/internal/py.js";
import { buildServer, callTool, close, configure } from "../src/mcp.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir, tempKuzu, uniqueNs } from "./helpers.js";

const FIXTURE = fileURLToPath(new URL("../../tests/fixtures/code", import.meta.url));
const CALLS = [
  ["a", "b", "CALLS"],
  ["b", "c", "CALLS"],
  ["c", "d", "CALLS"],
  ["d", "e", "CALLS"],
  ["e", "f", "CONSTRUCTS"],
  ["a", "c", "CALLS"],
  ["g", "a", "USES"],
] as const;

const FACTS = {
  entities: [..."abcdefg"].map((name) => ({ type: "Function", name })),
  relations: CALLS.map(([a, b, type]) => ({
    id: `relation:${a}${b}`,
    from_entity: `function:${a}`,
    type,
    to_entity: `function:${b}`,
    event_time: a === "a" && b === "c" ? "2026-01-01" : "2020-01-01",
  })),
};

const CONSTRUCTED = [
  [
    "svc.py",
    "python",
    "class Repo:\n    def get(self):\n        return 1\n\n\nclass Service:\n    def __init__(self):\n        self.repo = Repo()\n\n    def run(self):\n        return self.repo.get()\n\n\ndef handler():\n    s = Service()\n    return s.run()\n",
    "function:svc.py:handler",
    "method:svc.py:service.__init__",
    "class:svc.py:service",
    "class:svc.py:repo",
  ],
  [
    "Svc.java",
    "java",
    "class Repo {\n    int get() { return 1; }\n}\n\nclass Service {\n    Repo repo;\n    Service() { this.repo = new Repo(); }\n    int run() { return repo.get(); }\n}\n\nclass Main {\n    static int handler() {\n        Service s = new Service();\n        return s.run();\n    }\n}\n",
    "method:svc.java:main.handler",
    "method:svc.java:service.service",
    "class:svc.java:service",
    "class:svc.java:repo",
  ],
] as const;
const INHERITED = [
  [
    "app.py",
    "class Base:\n    def __init__(self):\n        self.x = 1\n\n\nclass Mid(Base):\n    pass\n\n\nclass Leaf(Mid):\n    pass\n\n\nclass Own(Base):\n    def __init__(self):\n        self.y = 2\n\n\ndef get_leaf():\n    return Leaf()\n\n\ndef get_own():\n    return Own()\n",
  ],
  [
    "app.ts",
    "class Base {\n  constructor(readonly x = 1) {}\n}\nclass Leaf extends Base {}\nclass Own extends Base {\n  y: number;\n  constructor() {\n    this.y = 2;\n  }\n}\nexport function getLeaf() {\n  return new Leaf();\n}\nexport function getOwn() {\n  return new Own();\n}\n",
  ],
] as const;
const PASSED = [
  [
    "app.py",
    "import asyncio\nimport functools\n\n\ndef helper(x):\n    return x + 1\n\n\ndef direct():\n    return helper(1)\n\n\ndef by_map(xs):\n    return list(map(helper, xs))\n\n\ndef by_partial():\n    return functools.partial(helper, 1)()\n\n\nasync def by_thread():\n    return await asyncio.to_thread(helper, 1)\n\n\ndef by_key(xs):\n    return sorted(xs, key=helper)\n\n\nalias = helper\n",
  ],
  [
    "util.ts",
    "export function helper(x: number): number {\n  return x + 1;\n}\n\nexport function direct(): number {\n  return helper(1);\n}\n\nexport function byMap(xs: number[]): number[] {\n  return xs.map(helper);\n}\n\nexport function byThen(p: Promise<number>): Promise<number> {\n  return p.then(helper);\n}\n\nexport function byTimer(): void {\n  setTimeout(helper, 10, 1);\n}\n\nmodule.exports = helper;\n",
  ],
] as const;
const PASSED_GRAMMARS = available("python") && available("typescript");
const CTOR_BASE = tempDir("sg-impact-ctor-");
const GRAMMARS = available("python") && available("java");

const reached = (result: ImpactResult) => result.reached.map((r) => [r.entity.id, r.distance, r.via.id]);
const ids = (result: ImpactResult) => result.reached.map((r) => r.entity.id);

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "impact");
  const graph = async (): Promise<SelfGraph> => {
    const g = open();
    await g.insert.facts(FACTS);
    return g;
  };

  it.runIf(GRAMMARS)("walks from a constructed class into its constructor", async () => {
    const walked = (result: ImpactResult) => result.reached.map((r) => [r.entity.id, r.distance, r.via.type]);
    for (const [path, language, text, handler, ctor, service, repo] of CONSTRUCTED) {
      const dir = mkdtempSync(join(CTOR_BASE, language));
      writeFileSync(join(dir, path), text);
      const g = open();
      await g.code.index(dir, { languages: [language] });
      const callees = walked(await g.code.impact(handler, { direction: "out" }));
      expect(callees).toContainEqual([ctor, 2, "CONTAINS"]);
      expect(callees).toContainEqual([repo, 3, "CONSTRUCTS"]);
      expect(walked(await g.code.impact(ctor))).toEqual([
        [service, 1, "CONTAINS"],
        [handler, 2, "CONSTRUCTS"],
      ]);
      expect((await g.code.impact(ctor, { types: ["CALLS"] })).reached).toEqual([]);
    }
  });

  it.runIf(PASSED_GRAMMARS)("walks between a base constructor and the subclasses that inherit it", async () => {
    const dir = mkdtempSync(join(CTOR_BASE, "inherited"));
    for (const [path, text] of INHERITED) writeFileSync(join(dir, path), text);
    const g = open();
    await g.code.index(dir, { languages: ["python", "typescript"] });
    const walked = (result: Pick<ImpactResult, "reached">) =>
      result.reached.map((r) => [r.entity.id, r.distance, r.via.type]);
    expect(walked(await g.code.impact("method:app.py:base.__init__"))).toEqual([
      ["class:app.py:base", 1, "CONTAINS"],
      ["class:app.py:mid", 2, "EXTENDS"],
      ["class:app.py:leaf", 3, "EXTENDS"],
      ["function:app.py:get_leaf", 4, "CONSTRUCTS"],
    ]);
    const ranges = {
      "app.py": [
        [1, 1],
        [3, 3],
      ],
    };
    expect(walked(await g.code.changeImpact(ranges))).toEqual([
      ["class:app.py:mid", 1, "EXTENDS"],
      ["class:app.py:leaf", 2, "EXTENDS"],
      ["function:app.py:get_leaf", 3, "CONSTRUCTS"],
    ]);
    expect(walked(await g.code.impact("function:app.py:get_leaf", { direction: "out" }))).toEqual([
      ["class:app.py:leaf", 1, "CONSTRUCTS"],
      ["class:app.py:mid", 2, "EXTENDS"],
      ["class:app.py:base", 3, "EXTENDS"],
      ["method:app.py:base.__init__", 4, "CONTAINS"],
    ]);
    expect(walked(await g.code.impact("function:app.py:get_own", { direction: "out" }))).toEqual([
      ["class:app.py:own", 1, "CONSTRUCTS"],
      ["method:app.py:own.__init__", 2, "CONTAINS"],
    ]);
    expect(walked(await g.code.impact("method:app.ts:base.constructor"))).toEqual([
      ["class:app.ts:base", 1, "CONTAINS"],
      ["class:app.ts:leaf", 2, "EXTENDS"],
      ["function:app.ts:getleaf", 3, "CONSTRUCTS"],
    ]);
  });

  it.runIf(PASSED_GRAMMARS)("reaches callers that pass a function as a value", async () => {
    const dir = mkdtempSync(join(CTOR_BASE, "passed"));
    for (const [path, text] of PASSED) writeFileSync(join(dir, path), text);
    const g = open();
    await g.code.index(dir, { languages: ["python", "typescript"] });
    const walked = async (id: string) =>
      (await g.code.impact(id)).reached.map((r) => [r.entity.id, r.via.type]).sort((a, b) => comparePy(a[0]!, b[0]!));
    expect(await walked("function:app.py:helper")).toEqual([
      ["file:app.py", "REFERENCES"],
      ["function:app.py:by_key", "REFERENCES"],
      ["function:app.py:by_map", "REFERENCES"],
      ["function:app.py:by_partial", "REFERENCES"],
      ["function:app.py:by_thread", "REFERENCES"],
      ["function:app.py:direct", "CALLS"],
    ]);
    expect(await walked("function:util.ts:helper")).toEqual([
      ["file:util.ts", "REFERENCES"],
      ["function:util.ts:bymap", "REFERENCES"],
      ["function:util.ts:bythen", "REFERENCES"],
      ["function:util.ts:bytimer", "REFERENCES"],
      ["function:util.ts:direct", "CALLS"],
    ]);
    expect(ids(await g.code.impact("function:util.ts:helper", { types: ["CALLS"] }))).toEqual([
      "function:util.ts:direct",
    ]);
  });

  it("follows calls past four hops both ways", async () => {
    const g = await graph();
    const callers = await g.code.impact("Function:F");
    expect(callers.start.id).toBe("function:f");
    expect(reached(callers)).toEqual([
      ["function:e", 1, "relation:ef"],
      ["function:d", 2, "relation:de"],
      ["function:c", 3, "relation:cd"],
      ["function:a", 4, "relation:ac"],
      ["function:b", 4, "relation:bc"],
    ]);
    expect(callers.truncated).toBe(false);
    expect(reached(await g.code.impact("function:a", { direction: "out" }))).toEqual([
      ["function:b", 1, "relation:ab"],
      ["function:c", 1, "relation:ac"],
      ["function:d", 2, "relation:cd"],
      ["function:e", 3, "relation:de"],
      ["function:f", 4, "relation:ef"],
    ]);
  });

  it("takes types, max_depth, limit, and as_of", async () => {
    const g = await graph();
    expect(reached(await g.code.impact("function:c", { types: ["uses", "calls"] }))).toEqual([
      ["function:a", 1, "relation:ac"],
      ["function:b", 1, "relation:bc"],
      ["function:g", 2, "relation:ga"],
    ]);
    expect(ids(await g.code.impact("function:a", { direction: "out", max_depth: 2 }))).toEqual([
      "function:b",
      "function:c",
      "function:d",
    ]);
    const cut = await g.code.impact("function:a", { direction: "out", limit: 3 });
    expect([ids(cut), cut.truncated]).toEqual([["function:b", "function:c", "function:d"], true]);
    const then = await g.code.impact("function:a", { direction: "out", as_of: "2025-01-01" });
    expect(reached(then).slice(0, 2)).toEqual([
      ["function:b", 1, "relation:ab"],
      ["function:c", 2, "relation:bc"],
    ]);
  });

  it("rejects bad arguments", async () => {
    const g = await graph();
    await expect(g.code.impact("function:zed")).rejects.toBeInstanceOf(NotFoundError);
    for (const [options, message] of [
      [{ direction: "both" as "in" }, "direction must be one of in, out, got 'both'"],
      [{ max_depth: 0 }, "max_depth must be >= 1, got 0"],
      [{ limit: 0 }, "limit must be >= 1, got 0"],
      [{ types: [] }, "types must name at least one relation type"],
    ] as const) {
      const call = g.code.impact("function:a", options);
      await expect(call).rejects.toBeInstanceOf(ValidationError);
      await expect(call).rejects.toThrow(message);
    }
  });

  it.runIf(available("python"))("follows the calls of an indexed codebase", async () => {
    const g = open();
    await g.code.index(FIXTURE, { languages: ["python"] });
    const callers = await g.code.impact("function:app/models.py:format_name");
    expect(reached(callers)[2]?.slice(0, 2)).toEqual(["method:app/main.py:service.run", 2]);
    expect(new Set(ids(callers))).toEqual(
      new Set(["function:app/main.py:main", "method:app/models.py:user.greet", "method:app/main.py:service.run"]),
    );
  });
}

describe("code impact from the CLI and MCP", () => {
  beforeAll(buildCli);
  afterAll(close);
  const kuzu = ["--store", "kuzu", "--uri", join(tempDir("sg-impact-"), "cli.kuzu"), "--namespace", "impact"];
  const cli = (args: string[], input?: string) => runCli([...kuzu, ...args], { input });

  it("prints the walk and rejects a bad depth", () => {
    expect(cli(["insert", "facts", "-"], JSON.stringify(FACTS)).code).toBe(0);
    const out = cli(["code", "impact", "function:a", "--out", "--depth", "1"]).out as ImpactResult;
    expect(out.reached.map((r) => [r.entity.id, r.via.id])).toEqual([
      ["function:b", "relation:ab"],
      ["function:c", "relation:ac"],
    ]);
    const bad = cli(["code", "impact", "function:a", "--depth", "0"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("max_depth must be >= 1, got 0");
  });

  it("serves code_impact as a read-only tool", async () => {
    await configure({
      ...DEFAULT_SETTINGS,
      store: "kuzu",
      uri: tempKuzu("sg-impact-mcp-"),
      namespace: uniqueNs("i"),
      tools: "all",
    });
    expect((await callTool("insert_facts", { facts: FACTS })).isError).toBe(false);
    const { result, isError } = await callTool("code_impact", { entity_id: "function:c", max_depth: 1 });
    expect(isError).toBe(false);
    expect(ids(result as ImpactResult)).toEqual(["function:a", "function:b"]);
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const client = new Client({ name: "test", version: "0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await (await buildServer()).connect(serverSide);
    await client.connect(clientSide);
    const tools = (await client.listTools()).tools;
    expect(tools.find((t) => t.name === "code_impact")?.annotations).toMatchObject({ readOnlyHint: true });
    await client.close();
  });
});

await forEachStore("code impact", suite);
