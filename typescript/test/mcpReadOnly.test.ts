import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DEFAULT_SETTINGS, ValidationError } from "../src/index.js";
import { buildServer, close, configure, INSTRUCTIONS, READ_ONLY_INSTRUCTIONS } from "../src/mcp.js";
import { checkSettings, settingsFromEnv } from "../src/runtime.js";
import { buildCli, CLI, cliError, runCli, tempKuzu } from "./helpers.js";

const uri = tempKuzu("selfgraph-mcp-ro-");
const READ_ONLY_MESSAGE = "read_only must be true or false (1, true, yes, on, 0, false, no, off), got";

afterAll(close);

/**
 * Connect an in-memory MCP client to a server built with the given read_only setting.
 *
 * @param readOnly (boolean | string | null): the read_only setting.
 * @return (Promise<import("@modelcontextprotocol/sdk/client/index.js").Client>): the connected client.
 */
async function connect(readOnly: boolean | string | null) {
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, read_only: readOnly });
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = await buildServer();
  const client = new Client({ name: "test", version: "0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  return client;
}

describe("read-only MCP server", () => {
  beforeAll(buildCli);

  it("takes booleans and truthy words and rejects anything else", () => {
    const parsed = (value: boolean | string | null) =>
      checkSettings({ ...DEFAULT_SETTINGS, read_only: value }).read_only;
    for (const [value, expected] of [
      [null, false],
      [true, true],
      [false, false],
      ["", false],
      [" Yes ", true],
      ["ON", true],
      ["1", true],
      ["true", true],
      ["0", false],
      ["false", false],
      ["no", false],
      ["off", false],
    ] as const) {
      expect(parsed(value)).toBe(expected);
    }
    expect(checkSettings(settingsFromEnv({}, { SELFGRAPH_READ_ONLY: "1" })).read_only).toBe(true);
    for (const bad of ["maybe", "2", 1]) {
      let caught: unknown;
      try {
        parsed(bad as string);
      } catch (exc) {
        caught = exc;
      }
      expect(caught).toBeInstanceOf(ValidationError);
      expect(caught).toMatchObject({ code: "invalid_setting", field: "read_only" });
      expect((caught as Error).message).toBe(`${READ_ONLY_MESSAGE} ${typeof bad === "string" ? `'${bad}'` : bad}`);
    }
  });

  it("lists only the reads, refuses writes as unknown tools, and says it is read-only", async () => {
    const full = await connect(null);
    expect((await full.listTools()).tools).toHaveLength(55);
    expect(full.getInstructions()).toBe(INSTRUCTIONS);
    await full.close();
    const client = await connect("true");
    try {
      const tools = (await client.listTools()).tools;
      const names = new Set(tools.map((t) => t.name));
      expect(names.size).toBe(30);
      for (const name of ["list_namespaces", "use_namespace", "retrieve", "check_citations"])
        expect(names.has(name)).toBe(true);
      for (const name of [
        "insert_facts",
        "create_entity",
        "maintenance_decay",
        "certify_relation",
        "sync_folder",
        "maintenance_rename_type",
        "maintenance_migrate_attributes",
      ]) {
        expect(names.has(name)).toBe(false);
      }
      expect(tools.every((t) => t.annotations?.readOnlyHint === true || t.name === "use_namespace")).toBe(true);
      expect(client.getInstructions()).toBe(READ_ONLY_INSTRUCTIONS);
      expect(READ_ONLY_INSTRUCTIONS.startsWith(INSTRUCTIONS)).toBe(true);
      for (const name of ["insert_facts", "delete_entity", "maintenance_prune"]) {
        const res = await client.callTool({ name, arguments: {} });
        expect(res.isError).toBe(true);
        expect(res.structuredContent).toMatchObject({ error: `unknown tool '${name}'`, code: "invalid_argument" });
      }
      const ready = await client.callTool({ name: "check_readiness", arguments: {} });
      expect(ready.structuredContent).toMatchObject({ reachable: true });
    } finally {
      await client.close();
    }
  });

  it("serves the reads from the CLI flag and rejects a bad variable before any command", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const client = new Client({ name: "test", version: "0" });
    const args = [CLI, "--store", "kuzu", "--uri", tempKuzu("selfgraph-mcp-ro-cli-"), "mcp", "--read-only"];
    await client.connect(new StdioClientTransport({ command: process.execPath, args }));
    try {
      expect((await client.listTools()).tools).toHaveLength(30);
      expect(client.getInstructions()).toBe(READ_ONLY_INSTRUCTIONS);
    } finally {
      await client.close();
    }
    for (const command of ["version", "mcp"]) {
      const res = runCli(["--store", "kuzu", "--uri", uri, command], { env: { SELFGRAPH_READ_ONLY: "maybe" } });
      expect([res.code, res.err]).toEqual([
        2,
        cliError("invalid_setting", `${READ_ONLY_MESSAGE} 'maybe'`, `selfgraph ${command}`, "read_only"),
      ]);
    }
  });
});
