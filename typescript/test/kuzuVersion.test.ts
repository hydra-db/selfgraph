import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { KuzuStore, StoreError } from "../src/index.js";
import { checkKuzuVersion } from "../src/stores/kuzu.js";
import { tempDir, withKuzuVersion } from "./helpers.js";

const root = tempDir("selfgraph-ts-version-");

describe("kuzu version check", () => {
  it.each([
    "0.11.3",
    "0.11.3.dev52",
    "0.11.3-dev.52",
    "0.11.4",
    "0.11.10",
    "0.12.0",
    "1.0",
    "1.0.0",
    undefined,
    null,
    "",
    "unknown",
    11,
  ])("accepts kuzu %s", (version) => {
    expect(() => checkKuzuVersion(version)).not.toThrow();
  });

  it("refuses an old kuzu when the store is built, before it creates the database", async () => {
    const path = join(root, "old", "graph.kuzu");
    const error = await withKuzuVersion("0.11.2", async () => new KuzuStore(path)).catch((exc: unknown) => exc);
    expect(error).toBeInstanceOf(StoreError);
    expect((error as StoreError).code).toBe("outdated_package");
    expect((error as StoreError).message).toContain("found 0.11.2");
    expect(existsSync(join(root, "old"))).toBe(false);
  });

  it("opens when reading the kuzu version throws", async () => {
    const kuzu = (await import("kuzu")).default;
    const spy = vi.spyOn(kuzu.Database, "getVersion").mockImplementation(() => {
      throw new Error("native getVersion failed");
    });
    const path = join(root, "broken", "graph.kuzu");
    const store = new KuzuStore(path);
    try {
      await store.initialize();
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    await store.close();
    await KuzuStore.closeDatabase(path);
  });
});
