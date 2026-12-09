import { expect, it } from "vitest";

import { StoreError } from "../src/index.js";
import { decodeRelation, decodeTombstone, decodeTrace } from "../src/serde.js";

const created = "2024-01-01T00:00:00Z";

it("rejects an unknown decision status", () => {
  const props = { id: "decision:x", title: "t", status: "bogus", created_at: created, updated_at: created };
  expect(() => decodeTrace(props, [])).toThrow(StoreError);
});

it("rejects a null certification time", () => {
  const props = {
    id: "relation:x",
    created_at: created,
    certifications_json: JSON.stringify([{ by: "a", at: null, until: null }]),
  };
  const edge = { from_entity: "person:a", to_entity: "person:b", type: "KNOWS" };
  expect(() => decodeRelation(props, edge)).toThrow(StoreError);
});

it("rejects an unknown tombstone kind or cause", () => {
  const base = { target_id: "person:a", kind: "entity", type: "Person", cause: "delete", deleted_at: created };
  expect(() => decodeTombstone({ ...base, kind: "bogus" })).toThrow(StoreError);
  expect(() => decodeTombstone({ ...base, cause: "bogus" })).toThrow(StoreError);
});

it("rejects a non-integer source count", () => {
  const props = { id: "relation:x", created_at: created, source_count: 1.5 };
  const edge = { from_entity: "person:a", to_entity: "person:b", type: "KNOWS" };
  expect(() => decodeRelation(props, edge)).toThrow(StoreError);
});
