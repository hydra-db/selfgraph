import { expect, it } from "vitest";

import { HINTS } from "../src/errors.js";
import { normalizeRelType } from "../src/ids.js";
import { fromTables, KuzuStore, SelfGraph, ValidationError } from "../src/index.js";
import { parseOrThrow } from "../src/models.js";
import { Schema } from "../src/schema.js";
import { tempKuzu } from "./helpers.js";

it("306 rejects schema relation types that normalize to empty", async () => {
  await using graph = new SelfGraph(new KuzuStore(tempKuzu("schema-306-"), { buffer_pool_size: 128 << 20 }));
  await graph.initialize();
  expect((await graph.entities.list()).items).toEqual([]);
  for (const value of ["!!!", "___", " - / ", "💥"]) {
    let normalized: ValidationError | undefined;
    try {
      normalizeRelType(value);
    } catch (err) {
      normalized = err as ValidationError;
    }
    expect(normalized).toBeInstanceOf(ValidationError);
    expect(() => parseOrThrow(Schema, { relations: [{ type: value }] }, "schema")).toThrowError(
      expect.objectContaining({
        message: normalized!.message,
        code: "invalid_argument",
        field: "relations[0].type",
        hint: HINTS.invalid_argument,
      }),
    );
  }
  expect(parseOrThrow(Schema, { relations: [{ type: "works at" }] }, "schema").relations[0]!.type).toBe("works at");
});

it("1531 ignores type words inside quoted values", () => {
  const types = [
    ["enum('created','updated')", "string"],
    ["set('point','int')", "string"],
    ["ENUM('it''s a date','x')", "string"],
    ["enum('created','upda", "string"],
    ["date default 'json'", "datetime"],
    ["int unsigned", "integer"],
  ];
  const columns = types.map(([type], i) => ({ name: `c${i}`, type }));
  const schema = fromTables([{ name: "orders", columns }]);
  expect(schema.entities[0]!.properties.map((prop) => prop.type)).toEqual(types.map(([, mapped]) => mapped));
});
it("656 rejects an ambiguous short reference", () => {
  const sales = { name: "sales.orders" };
  const archive = { name: "archive.orders" };
  const items = { name: "reporting.line_items", columns: [{ name: "order_id", references: "orders" }] };
  for (const [tables, matches] of [
    [[sales, archive, items], "'sales.orders', 'archive.orders'"],
    [[archive, sales, items], "'archive.orders', 'sales.orders'"],
  ] as const) {
    let err: ValidationError | undefined;
    try {
      fromTables(tables);
    } catch (exc) {
      err = exc as ValidationError;
    }
    expect(err).toBeInstanceOf(ValidationError);
    expect([err?.code, err?.field]).toEqual(["invalid_argument", undefined]);
    expect(err?.message).toBe(`tables[2].columns[0].references: ambiguous table 'orders': matches ${matches}`);
  }
  const qualified = { name: "reporting.line_items", columns: [{ name: "order_id", references: "sales.orders" }] };
  for (const tables of [
    [sales, archive, qualified],
    [archive, sales, qualified],
  ]) {
    expect(fromTables(tables).relations[0]!.to.types).toEqual(["SalesOrder"]);
  }
  expect(fromTables([sales, items]).relations[0]!.to.types).toEqual(["Order"]);
  expect(fromTables([{ name: "orders" }, sales, items]).relations[0]!.to.types).toEqual(["Order"]);
  expect(fromTables([sales, { name: "orders" }, items]).relations[0]!.to.types).toEqual(["Order"]);
  let dupErr: ValidationError | undefined;
  try {
    fromTables([sales, sales, archive, items]);
  } catch (exc) {
    dupErr = exc as ValidationError;
  }
  expect(dupErr).toBeInstanceOf(ValidationError);
  expect(dupErr?.message).toBe(
    "tables[3].columns[0].references: ambiguous table 'orders': matches 'sales.orders', 'archive.orders'",
  );
  let err: ValidationError | undefined;
  try {
    fromTables([{ name: "orders", columns: [{ name: "customer_id", references: "customers" }] }]);
  } catch (exc) {
    err = exc as ValidationError;
  }
  expect(err).toBeInstanceOf(ValidationError);
  expect(err?.message).toBe("tables[0].columns[0].references: unknown table 'customers'");
});
