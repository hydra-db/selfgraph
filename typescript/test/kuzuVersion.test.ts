import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { HINTS } from "../src/errors.js";
import { KuzuStore, StoreError } from "../src/index.js";
import { checkKuzuVersion } from "../src/stores/kuzu.js";
import { withKuzuVersion } from "./helpers.js";

const root = mkdtempSync(join(tmpdir(), "selfgraph-ts-version-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function refusal(call: () => unknown): StoreError {
  try {
    call();
  } catch (exc) {
    expect(exc).toBeInstanceOf(StoreError);
    return exc as StoreError;
  }
  throw new Error("the version was accepted");
}

describe("kuzu version check", () => {
  it.each(["0.11.2", "0.6.1", "0.11.2.dev5", "0.11.2-dev.29", "0.11", "0.10.99", "0.0.4"])(
    "refuses kuzu %s with the upgrade command",
    (version) => {
      const error = refusal(() => checkKuzuVersion(version));
      expect([error.code, error.field, error.hint, error.message]).toEqual([
        "outdated_package",
        undefined,
        HINTS.outdated_package,
        `KuzuStore needs kuzu 0.11.3 or later, found ${version}; npm install kuzu@^0.11.3`,
      ]);
    },
  );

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

  it("opens when kuzu reports no readable version", async () => {
    const path = join(root, "unknown", "graph.kuzu");
    const store = new KuzuStore(path);
    await withKuzuVersion("unknown", () => store.initialize());
    await store.close();
    await KuzuStore.closeDatabase(path);
  });
});
