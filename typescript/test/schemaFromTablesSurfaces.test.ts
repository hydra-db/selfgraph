import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildServer, close, compact, configure } from "../src/mcp.js";
import { DEFAULT_SETTINGS } from "../src/runtime.js";
import { buildCli, runCli, tempDir } from "./helpers.js";

const tables = [
  {
    name: "sales.orders",
    columns: [
      { name: "amount", type: "numeric", nullable: false },
      { name: "customer_id", references: "sales.customers" },
    ],
  },
  { name: "sales.customers", columns: [{ name: "email", type: "text" }] },
];
const expected = {
  entities: [
    {
      name: "Order",
      certified: false,
      properties: [{ name: "amount", type: "float", required: true, description: null }],
    },
    { name: "Customer", certified: false },
  ],
  relations: [{ type: "HAS_CUSTOMER", from: { types: ["Order"] }, to: { types: ["Customer"] } }],
};

beforeAll(buildCli);
afterAll(close);

it("drafts schema JSON from a file and stdin without opening a connection", () => {
  const dir = tempDir("sg-table-draft-");
  const path = join(dir, "tables.json");
  writeFileSync(path, JSON.stringify(tables));
  for (const source of [path, "-"]) {
    const result = runCli(["schema", "from-tables", source], {
      input: JSON.stringify(tables),
      env: { SELFGRAPH_STORE: "kuzu", SELFGRAPH_URI: "/dev/null/unreachable" },
    });
    expect(result.code).toBe(0);
    expect(result.out).toMatchObject({ name: null, ...expected });
  }
});

it.each([{}, [1], [{ columns: [] }]])("rejects invalid table metadata %j", (input) => {
  const result = runCli(["schema", "from-tables", "-"], { input: JSON.stringify(input) });
  expect(result.code).toBe(2);
  expect(result.err).toContain("error[invalid_argument]: tables");
});

it.each([false, true])("drafts through read-only MCP without a connection (read_only=%s)", async (read_only) => {
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: "/dev/null/unreachable", read_only, tools: "all" });
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = await buildServer();
  const client = new Client({ name: "test", version: "0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  try {
    const registered = (await client.listTools()).tools.find((tool) => tool.name === "draft_schema_from_tables");
    expect(registered?.annotations).toMatchObject({ readOnlyHint: true });
    const result = await client.callTool({ name: "draft_schema_from_tables", arguments: { tables, name: "Sales" } });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject(compact({ name: "Sales", ...expected }) as object);
  } finally {
    await client.close();
    await server.close();
  }
});
