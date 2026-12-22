import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DEFAULT_SETTINGS } from "../src/index.js";
import { buildServer, callTool, close, configure, servedTools, TOOLS } from "../src/mcp.js";
import type { GraphSettings } from "../src/runtime.js";
import { buildCli, CLI, tempKuzu } from "./helpers.js";

const uri = tempKuzu("selfgraph-mcp-ro-");

afterAll(close);

/**
 * Connect an in-memory MCP client to a server built with the given read_only and tools settings.
 *
 * @param readOnly (boolean | string | null): the read_only setting.
 * @param tools (string | null): the tools setting.
 * @param over (Partial<GraphSettings>): other settings, such as namespace and pin_namespace.
 * @return (Promise<import("@modelcontextprotocol/sdk/client/index.js").Client>): the connected client.
 */
async function connect(
  readOnly: boolean | string | null,
  tools: string | null = "all",
  over: Partial<GraphSettings> = {},
) {
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, read_only: readOnly, tools, ...over });
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = await buildServer();
  const client = new Client({ name: "test", version: "0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  return client;
}

describe("MCP namespace pin", () => {
  beforeAll(buildCli);

  it("hides the other namespaces and the tools that reach them", async () => {
    const pub = `pub-${Date.now()}`;
    const secret = `secret-${Date.now()}`;
    for (const [namespace, name] of [
      [pub, "Ann"],
      [secret, "Boss"],
    ] as const) {
      await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace, tools: "all" });
      const facts = { entities: [{ name, type: "Person" }] };
      expect((await callTool("insert_facts", { facts })).isError).toBe(false);
    }
    const pinned = await connect("true", "admin", { namespace: pub });
    try {
      const names = (await pinned.listTools()).tools.map((t) => t.name);
      expect(names).toContain("list_namespaces");
      expect(names.filter((n) => n === "use_namespace" || n === "run_cypher")).toEqual([]);
      const listed = (await pinned.callTool({ name: "list_namespaces", arguments: {} })).structuredContent as {
        active: string;
        namespaces: { namespace: string }[];
      };
      expect([listed.active, listed.namespaces.map((n) => n.namespace)]).toEqual([pub, [pub]]);
      for (const [name, args] of [
        ["use_namespace", { namespace: secret }],
        ["run_cypher", { query: "RETURN 1" }],
      ] as const) {
        const res = await pinned.callTool({ name, arguments: args });
        expect(res.isError).toBe(true);
        expect(res.structuredContent).toMatchObject({
          error: `tool '${name}' is not served: this server is pinned to its namespace; restart it with --no-pin-namespace (or SELFGRAPH_PIN_NAMESPACE=0) to switch`,
          code: "tool_not_served",
          field: "pin_namespace",
        });
      }
    } finally {
      await pinned.close();
    }
    const open = await connect("true", "admin", { namespace: pub, pin_namespace: "off" });
    try {
      const names = (await open.listTools()).tools.map((t) => t.name);
      expect(names).toEqual(expect.arrayContaining(["use_namespace", "run_cypher"]));
      const listed = (await open.callTool({ name: "list_namespaces", arguments: {} })).structuredContent as {
        namespaces: { namespace: string }[];
      };
      expect(listed.namespaces.map((n) => n.namespace)).toEqual(expect.arrayContaining([pub, secret]));
    } finally {
      await open.close();
    }
  });

  it("takes --pin-namespace and --no-pin-namespace on the CLI", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    for (const [flags, count] of [
      [["--read-only", "--no-pin-namespace"], 32],
      [["--pin-namespace"], 61],
    ] as const) {
      const client = new Client({ name: "test", version: "0" });
      const args = [CLI, "--store", "kuzu", "--uri", tempKuzu("selfgraph-mcp-pin-cli-"), "mcp", ...flags];
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [...args, "--tools", "all"] }));
      try {
        expect((await client.listTools()).tools).toHaveLength(count);
      } finally {
        await client.close();
      }
    }
  });
});

describe("MCP tool profiles", () => {
  beforeAll(buildCli);

  it("names only served tools in descriptions and names the profile for an unknown tool", async () => {
    const every = TOOLS.map((t) => t.name);
    for (const profile of ["core", "write", "admin", "all"]) {
      const served = servedTools(false, profile);
      const names = new Set(served.map((t) => t.name));
      const named = served.flatMap((t) => every.filter((w) => !names.has(w) && t.description.includes(w)));
      expect(named).toEqual([]);
    }
    for (const [tools, name, profile] of [
      ["core", "get_entity", "write"],
      ["write", "run_cypher", "admin"],
      ["admin", "upsert_text", null],
    ] as const) {
      const client = await connect(null, tools);
      try {
        const res = await client.callTool({ name, arguments: {} });
        expect(res.structuredContent).toMatchObject(
          profile
            ? {
                error: `unknown tool '${name}'; the ${profile} profile serves it: pass --tools ${profile} (or SELFGRAPH_TOOLS=${profile})`,
                code: "invalid_argument",
                field: "tools",
              }
            : { error: "unknown tool 'upsert_text'; call insert_text, which does the same" },
        );
      } finally {
        await client.close();
      }
    }
  });

  it("names the flag and the larger profile when a read-only or pinned core server needs both", async () => {
    const client = await connect("true", null);
    try {
      for (const [name, flag, field, profile, verb] of [
        [
          "create_entity",
          "read-only; restart it without --read-only (or SELFGRAPH_READ_ONLY)",
          "read_only",
          "write",
          "write",
        ],
        [
          "maintenance_prune",
          "read-only; restart it without --read-only (or SELFGRAPH_READ_ONLY)",
          "read_only",
          "admin",
          "write",
        ],
        [
          "run_cypher",
          "pinned to its namespace; restart it with --no-pin-namespace (or SELFGRAPH_PIN_NAMESPACE=0)",
          "pin_namespace",
          "admin",
          "switch",
        ],
      ] as const) {
        const res = await client.callTool({ name, arguments: {} });
        expect(res.structuredContent).toMatchObject({
          error: `tool '${name}' is not served: this server is ${flag} and with --tools ${profile} (or SELFGRAPH_TOOLS=${profile}) to ${verb}`,
          code: "tool_not_served",
          field,
        });
      }
    } finally {
      await client.close();
    }
  });
});
