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

it("1606 reads type names as whole words", () => {
  const types = [
    ["update_kind", "string"],
    ["candidate_state", "string"],
    ["realm_status", "string"],
    ["app.lifetime_tier", "string"],
    ["boolean_like", "string"],
    ["jsonpath", "string"],
    ["serialized_form", "string"],
    ["NUMBER(10,2)", "float"],
    ["smallmoney", "float"],
    ["double precision", "float"],
    ["BINARY_DOUBLE", "float"],
    ["BIGNUMERIC", "float"],
    ["float8", "float"],
    ["bigserial", "integer"],
    ["pls_integer", "integer"],
    ["Nullable(Int32)", "integer"],
    ["timestamp with time zone", "datetime"],
    ["TIMESTAMP_NTZ(9)", "datetime"],
    ["timestamptz", "datetime"],
    ["datetime2(7)", "datetime"],
    ["datetimeoffset", "datetime"],
    ["smalldatetime", "datetime"],
    ["DateTime64(3)", "datetime"],
    ["jsonb", "json"],
    ["bool", "boolean"],
    ["DECFLOAT(16)", "float"],
    ["SMALLFLOAT", "float"],
    ["half_float", "float"],
    ["BFLOAT16", "float"],
    ["DOUBLE_PRECISION", "float"],
    ["DECIMALV3(9,2)", "float"],
    ["SMALLDECIMAL", "float"],
    ["SIMPLE_INTEGER", "integer"],
    ["TIMESTAMP_MICROS", "datetime"],
    ["DATETIMEV2(3)", "datetime"],
    ["SECONDDATE", "datetime"],
    ["bool8", "boolean"],
  ];
  const columns = types.map(([type], i) => ({ name: `c${i}`, type }));
  const schema = fromTables([{ name: "orders", columns }]);
  expect(schema.entities[0]!.properties.map((prop, i) => [types[i]![0], prop.type])).toEqual(types);
});
