import { afterEach, describe, expect, it, vi } from "vitest";
import { StoreError } from "../src/errors.js";
import type { GraphStore } from "../src/protocols.js";
import { reachable, type StoreSpec, selectedStores, specLabel } from "./helpers.js";

/**
 * A store spec whose store fails to initialize with the given error.
 *
 * @param error (Error): the error initialize throws.
 * @return (StoreSpec): the spec.
 */
const failing = (error: Error): StoreSpec => ({
  name: "failing",
  transactional: false,
  make: () =>
    ({
      initialize: async () => {
        throw error;
      },
      close: async () => undefined,
    }) as unknown as GraphStore,
});

afterEach(() => vi.unstubAllEnvs());

describe("test store selection", () => {
  it("throws on an unknown store name instead of selecting nothing", () => {
    vi.stubEnv("SELFGRAPH_TEST_STORES", "kuzu,sqllite");
    expect(() => selectedStores()).toThrow(
      "unknown test store 'sqllite'; use one of: neo4j, memgraph, falkordb, kuzu, ladybug, sqlite, hydradb",
    );
  });

  it("selects known names", () => {
    vi.stubEnv("SELFGRAPH_TEST_STORES", " SQLite ,ladybug");
    expect(selectedStores().map(specLabel)).toEqual(["ladybug", "sqlite"]);
    vi.stubEnv("SELFGRAPH_TEST_STORES", "");
    expect(selectedStores().length).toBe(7);
  });

  it("skips only an absent backend, and never one that is required", async () => {
    const absent = failing(new StoreError("connection refused", { code: "store_unreachable" }));
    expect(await reachable(absent)).toBe(false);
    await expect(reachable(absent, true)).rejects.toThrow("connection refused");
    await expect(reachable(failing(new Error("broken setup")))).rejects.toThrow("broken setup");
    const uninstalled: StoreSpec = {
      name: "uninstalled",
      transactional: false,
      make: () => {
        throw new StoreError("the package is required", { code: "missing_package" });
      },
    };
    expect(await reachable(uninstalled)).toBe(false);
  });
});
