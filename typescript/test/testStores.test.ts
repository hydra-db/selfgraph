import { afterEach, describe, expect, it, vi } from "vitest";
import { selectedStores, specLabel } from "./helpers.js";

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
});
