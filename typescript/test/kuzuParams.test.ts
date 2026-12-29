import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";
import { SelfGraph } from "../src/client.js";
import { KuzuStore } from "../src/stores/kuzu.js";
import { buildCli, tempKuzu } from "./helpers.js";

const KUZU = tempKuzu("selfgraph-kuzu-params-");

beforeAll(buildCli);

it("fails a raw query whose parameter is missing and names it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "selfgraph-params-missing-"));
  const g = new SelfGraph(new KuzuStore(join(dir, "params.kuzu")));
  try {
    await expect(g.runCypher("MATCH (n:N) WHERE n.id = $id RETURN n.id")).rejects.toThrow(/^missing parameter \$id$/);
    expect((await g.runCypher("RETURN '$id' AS x")).rows).toEqual([{ x: "$id" }]);
  } finally {
    await g.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("empty Kuzu query parameters", () => {
  it("rejects empty containers through the SDK, naming the parameter and nested path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "selfgraph-params-"));
    const g = new SelfGraph(new KuzuStore(join(dir, "params.kuzu")));
    try {
      const message = (path: string, kind: string) =>
        `parameter '${path}' is an empty ${kind}, which Kuzu cannot type; pass a non-empty ${kind}`;
      for (const [param, path, kind] of [
        [[], "x", "list"],
        [{}, "x", "map"],
        [{ a: [] }, "x.a", "list"],
        [{ a: { b: {} } }, "x.a.b", "map"],
      ] as const) {
        const exc = (await g.runCypher("RETURN $x AS x", { x: param }).catch((e: unknown) => e)) as {
          message: string;
          code: string;
          field: string;
        };
        expect(exc.message).toBe(message(path, kind));
        expect([exc.code, exc.field]).toEqual(["invalid_argument", "x"]);
      }
      expect((await g.runCypher("RETURN $x AS x", { x: [1] })).rows).toEqual([{ x: [1] }]);
      expect((await g.runCypher("RETURN $x AS x", { x: [{ a: 1 }] })).rows).toEqual([{ x: [{ a: 1 }] }]);
      await expect(g.runCypher("RETURN $x AS x", { x: [{}] })).rejects.toThrow(
        "parameter 'x[0]' is an empty map, which Kuzu cannot type; pass a non-empty map",
      );
    } finally {
      await g.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an empty parameter through MCP with the same error fields", async () => {
    const { callTool, close, configure } = await import("../src/mcp.js");
    const { DEFAULT_SETTINGS } = await import("../src/runtime.js");
    await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: KUZU, namespace: "mcp_empty_param" });
    try {
      const { result, isError } = await callTool("run_cypher", { query: "RETURN $x AS x", params: { x: [] } });
      expect(isError).toBe(true);
      expect(result).toMatchObject({
        error: "parameter 'x' is an empty list, which Kuzu cannot type; pass a non-empty list",
        error_type: "ValidationError",
        code: "invalid_argument",
        field: "x",
        tool: "run_cypher",
      });
    } finally {
      await close();
    }
  });
});
