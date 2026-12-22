import { expect, it } from "vitest";
import {
  CypherStore,
  FalkorDBStore,
  HydraDBStore,
  KuzuStore,
  Neo4jStore,
  PgHydraDBStore,
  SelfGraph,
  SQLiteStore,
  ValidationError,
} from "../src/index.js";
import type { CypherResult } from "../src/models.js";
import type { GraphStore } from "../src/protocols.js";
import { STORE_METHODS } from "../src/protocols.js";
import { LocalHydraDBStore } from "../src/stores/localHydradb.js";

class CypherOnly {
  async runCypher(): Promise<CypherResult> {
    return { columns: [], rows: [], counters: {}, warnings: [] };
  }

  async initialize(): Promise<void> {}

  async transaction<T>(fn: (tx: CypherOnly) => Promise<T>): Promise<T> {
    return fn(this);
  }
}

it("refuses a store with only Cypher at construction, naming the first missing method", () => {
  const construct = () => new SelfGraph(new CypherOnly() as unknown as GraphStore);
  expect(construct).toThrow(ValidationError);
  expect(construct).toThrow(/^store must have a getNode method, got CypherOnly$/);
  try {
    construct();
  } catch (error) {
    expect(error).toMatchObject({ code: "invalid_argument", field: "store" });
  }
});

it.each([
  CypherStore,
  Neo4jStore,
  FalkorDBStore,
  HydraDBStore,
  LocalHydraDBStore,
  KuzuStore,
  SQLiteStore,
  PgHydraDBStore,
])("gives the built-in %o every required primitive", (store) => {
  const proto = store.prototype as unknown as Record<string, unknown>;
  expect(STORE_METHODS.filter((name) => typeof proto[name] !== "function")).toEqual([]);
});

it("names the missing store when SelfGraph is built with no argument", () => {
  const construct = () => new (SelfGraph as unknown as new () => SelfGraph)();
  expect(construct).toThrow(ValidationError);
  expect(construct).toThrow(/^SelfGraph needs a store; use SelfGraph\.fromEnv\(\) to open the project's local graph$/);
  try {
    construct();
  } catch (error) {
    expect(error).toMatchObject({ code: "invalid_argument", field: "store" });
  }
});

it.each([
  ["CypherStore", () => new (CypherStore as unknown as new () => unknown)(), "uri", "undefined"],
  ["Neo4jStore", () => new (Neo4jStore as unknown as new () => unknown)(), "uri", "undefined"],
  ["HydraDBStore", () => new (HydraDBStore as unknown as new () => unknown)(), "uri", "undefined"],
  ["HydraDBStore", () => new (HydraDBStore as unknown as new (uri: unknown) => unknown)(7687), "uri", "number"],
  ["PgHydraDBStore", () => new (PgHydraDBStore as unknown as new () => unknown)(), "uri", "undefined"],
  [
    "PgHydraDBStore",
    () => new (PgHydraDBStore as unknown as new (uri: string) => unknown)("postgresql://localhost/db"),
    "graph",
    "undefined",
  ],
])("names the missing argument when %s is built without it", (owner, construct, field, got) => {
  expect(construct).toThrow(`${owner} needs a ${field} string, got ${got}`);
  try {
    construct();
  } catch (error) {
    expect(error).toBeInstanceOf(ValidationError);
    expect(error).toMatchObject({ code: "invalid_argument", field });
  }
});
