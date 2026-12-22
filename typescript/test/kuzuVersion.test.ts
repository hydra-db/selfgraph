import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { KuzuStore } from "../src/index.js";
import { checkKuzuVersion } from "../src/stores/kuzu.js";

const root = mkdtempSync(join(tmpdir(), "selfgraph-ts-version-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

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
