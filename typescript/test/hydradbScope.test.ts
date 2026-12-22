import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { HydraDBStore, ValidationError } from "../src/index.js";
import { buildStore, checkSettings, DEFAULT_SETTINGS, ignoredSettings } from "../src/runtime.js";
import { tenantDatabase } from "../src/stores/hydradb.js";
import { KuzuStore } from "../src/stores/kuzu.js";

const BAD_ID = "must be a nonempty string with no control characters or lone surrogates";

const databaseOf = (store: HydraDBStore): string => (store as unknown as { database: string }).database;

describe("HydraDB tenant scope", () => {
  it("scopes the database name as HydraDB spells it", async () => {
    const stores = [
      new HydraDBStore("bolt://127.0.0.1:1", { tenant: "tenant-a" }),
      new HydraDBStore("bolt://127.0.0.1:1", { database: "hydradb", tenant: "acme", sub_tenant: "team-1" }),
      new HydraDBStore("bolt://127.0.0.1:1", { tenant: "acme", sub_tenant: "" }),
      new HydraDBStore("bolt://127.0.0.1:1", { database: "work" }),
    ];
    expect(stores.map(databaseOf)).toEqual([
      "default.scope1.dGVuYW50LWE._",
      "hydradb.scope1.YWNtZQ.dGVhbS0x",
      "default.scope1.YWNtZQ._",
      "work",
    ]);
    for (const store of stores) await store.close();
  });

  it.each([
    [{ tenant: "" }, "tenant", `HydraDB tenant ${BAD_ID}`],
    [{ tenant: "a\u0085b" }, "tenant", `HydraDB tenant ${BAD_ID}`],
    [{ tenant: "a", sub_tenant: "b\nc" }, "sub_tenant", `HydraDB sub_tenant ${BAD_ID}`],
    [{ tenant: "a\ud800" }, "tenant", `HydraDB tenant ${BAD_ID}`],
    [{ tenant: "a", sub_tenant: "\udfff" }, "sub_tenant", `HydraDB sub_tenant ${BAD_ID}`],
    [{ sub_tenant: "team-1" }, "sub_tenant", "HydraDB sub_tenant needs a tenant"],
    [
      { tenant: "x".repeat(200) },
      "tenant",
      "HydraDB scoped database name is 284 bytes, over the 255-byte limit; use a shorter tenant or sub_tenant",
    ],
  ])("refuses %o with the option named", (options, field, message) => {
    let caught: unknown;
    try {
      new HydraDBStore("bolt://127.0.0.1:1", options);
    } catch (exc) {
      caught = exc;
    }
    expect(caught).toBeInstanceOf(ValidationError);
    const err = caught as ValidationError;
    expect([err.code, err.field, err.message]).toEqual(["invalid_setting", field, message]);
  });

  it("takes tenant settings on the hydradb store and ignores them elsewhere", async () => {
    const hydradb = {
      ...DEFAULT_SETTINGS,
      store: "hydradb",
      uri: "bolt://127.0.0.1:1",
      tenant: "acme",
      sub_tenant: "team-1",
    };
    const store = buildStore(hydradb) as HydraDBStore;
    expect(databaseOf(store)).toBe("default.scope1.YWNtZQ.dGVhbS0x");
    await store.close();
    expect(ignoredSettings(hydradb)).toEqual([]);
    for (const kind of ["neo4j", "cypher", "memgraph", "falkordb", "postgres", "kuzu", "ladybug", "sqlite"]) {
      const settings = { ...DEFAULT_SETTINGS, store: kind, tenant: "acme", sub_tenant: "team-1" };
      expect(ignoredSettings(settings).slice(-2), kind).toEqual(["tenant", "sub_tenant"]);
    }
  });

  it.each([
    ["", null, "tenant"],
    [null, "team-1", "sub_tenant"],
    ["a\ud800", null, "tenant"],
    ["x".repeat(200), null, "tenant"],
  ])("refuses tenant %o and sub_tenant %o in checkSettings without a store", (tenant, sub_tenant, field) => {
    for (const settings of [
      { ...DEFAULT_SETTINGS, store: "hydradb", uri: "bolt://127.0.0.1:1", tenant, sub_tenant },
      { ...DEFAULT_SETTINGS, tenant, sub_tenant },
    ]) {
      let caught: unknown;
      try {
        checkSettings(settings);
      } catch (exc) {
        caught = exc;
      }
      expect(caught).toBeInstanceOf(ValidationError);
      expect([(caught as ValidationError).code, (caught as ValidationError).field]).toEqual(["invalid_setting", field]);
    }
    const neo4j = { ...DEFAULT_SETTINGS, store: "neo4j", uri: "bolt://127.0.0.1:1", tenant, sub_tenant };
    expect(checkSettings(neo4j).sub_tenant).toBe(sub_tenant);
  });

  it("migrates by default into the tenant scope later commands read", async () => {
    const seen: unknown[][] = [];
    const source = join(mkdtempSync(join(tmpdir(), "sg-migrate-")), "graph.kuzu");
    const seed = new KuzuStore(source);
    await seed.initialize();
    await seed.close();
    for (const key of ["STORE", "URI", "DATABASE", "TENANT", "SUB_TENANT"]) vi.stubEnv(`SELFGRAPH_${key}`, undefined);
    vi.resetModules();
    vi.doMock("../src/stores/localHydradb.js", () => ({
      LocalHydraDBStore: class {
        constructor(_folder: string, ...rest: unknown[]) {
          seen.push(rest);
          throw new Error("recorded");
        }
      },
    }));
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const fresh = await import("../src/cli.js");
      const argv = ["--database", "work", "--tenant", "acme", "--sub-tenant", "team-1", "migrate", "--from", source];
      expect(await fresh.main(argv)).not.toBe(0);
      expect(seen.map(([database, , tenant, subTenant]) => [database, tenant, subTenant])).toEqual([
        ["work", "acme", "team-1"],
      ]);
    } finally {
      err.mockRestore();
      vi.doUnmock("../src/stores/localHydradb.js");
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("never puts distinct tenants in the same scope", () => {
    const pairs: Array<[string, string | null]> = [
      ["a", null],
      ["b", null],
      ["\ufffd", null],
      ["é", null],
      ["e\u0301", null],
      ["\u{1f600}", null],
      ["a.b", null],
      ["a", "b"],
      ["ab", null],
      ["a", "_"],
      ["a_", null],
    ];
    const names = pairs.map(([tenant, subTenant]) => tenantDatabase(null, tenant, subTenant));
    expect(new Set(names).size).toBe(pairs.length);
    for (const tenant of ["\ud800", "a\udfff"])
      expect(() => tenantDatabase(null, tenant, null)).toThrow(ValidationError);
  });
});
