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
