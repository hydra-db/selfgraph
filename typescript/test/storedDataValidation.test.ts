import { expect, it } from "vitest";

import { StoreError } from "../src/index.js";
import { decodePreference, decodeRelation, decodeTombstone, decodeTrace } from "../src/serde.js";

const created = "2024-01-01T00:00:00Z";
const edge = { from_entity: "person:a", to_entity: "person:b", type: "KNOWS" };
const relationProps = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "relation:x",
  ns: "codes",
  revision: 1,
  is_current: true,
  created_at: created,
  ...overrides,
});

function malformed(fn: () => unknown): StoreError {
  try {
    fn();
  } catch (exc) {
    expect(exc).toBeInstanceOf(StoreError);
    expect(exc).toMatchObject({ code: "invalid_stored_data", field: "doc" });
    return exc as StoreError;
  }
  throw new Error("expected the decoder to reject the stored record");
}

it("rejects an unknown decision status with the stored-data code", () => {
  const props = {
    id: "decision:x",
    ns: "codes",
    title: "t",
    status: "bogus",
    created_at: created,
    updated_at: created,
  };
  const exc = malformed(() => decodeTrace(props, []));
  expect(exc.message).toBe("stored document 'decision:x' in namespace 'codes' is malformed");
});

it("rejects a null certification time", () => {
  const props = relationProps({ certifications_json: JSON.stringify([{ by: "a", at: null, until: null }]) });
  const exc = malformed(() => decodeRelation(props, edge));
  expect(exc.message).toContain("'relation:x'");
});

it("rejects an unknown tombstone kind or cause", () => {
  const base = {
    ns: "codes",
    target_id: "person:a",
    kind: "entity",
    type: "Person",
    cause: "delete",
    deleted_at: created,
  };
  malformed(() => decodeTombstone({ ...base, kind: "bogus" }));
  malformed(() => decodeTombstone({ ...base, cause: "bogus" }));
});

it("matches Python int() for stored counts and revisions", () => {
  const countOf = (value: unknown) => decodeRelation(relationProps({ source_count: value }), edge).source_count;
  expect(countOf(1.5)).toBe(1);
  expect(countOf("2")).toBe(2);
  expect(countOf(true)).toBe(1);
  expect(countOf("1_0")).toBe(10);
  expect(countOf("")).toBe(0);
  expect(decodeRelation(relationProps(), edge).source_count).toBe(0);
  for (const bad of ["0x10", " ", "1.5", "1e3"]) {
    malformed(() => countOf(bad));
  }
  expect(decodeRelation(relationProps({ revision: 1.5 }), edge).revision).toBe(1);
  expect(decodeRelation(relationProps({ revision: "2" }), edge).revision).toBe(2);
  const noRevision = relationProps();
  delete noRevision.revision;
  malformed(() => decodeRelation(noRevision, edge));
});

it("matches Python float() for stored relevance", () => {
  const relevanceOf = (value: unknown) => decodeRelation(relationProps({ relevance: value }), edge).relevance;
  expect(relevanceOf("inf")).toBe(Infinity);
  expect(relevanceOf("Infinity")).toBe(Infinity);
  expect(relevanceOf("-infinity")).toBe(-Infinity);
  expect(relevanceOf("nan")).toBeNaN();
  expect(relevanceOf("1_0.5")).toBe(10.5);
  for (const bad of ["", "abc", "0x10"]) {
    malformed(() => relevanceOf(bad));
  }
});

it("requires is_current and matches Python bool()", () => {
  const noCurrent = relationProps();
  delete noCurrent.is_current;
  malformed(() => decodeRelation(noCurrent, edge));
  expect(decodeRelation(relationProps({ is_current: "false" }), edge).is_current).toBe(true);
  expect(decodeRelation(relationProps({ is_current: 0 }), edge).is_current).toBe(false);
});

it("matches Python int(), float() and required is_current for preferences", () => {
  const preferenceEdge = { value_entity: "person:b", profile_id: "profile:x", stance: "preference" as const };
  const base: Record<string, unknown> = {
    id: "preference:x",
    ns: "codes",
    revision: 1.5,
    subject_entity: "person:a",
    key: "k",
    created_at: created,
    is_current: true,
    strength: "inf",
  };
  const decoded = decodePreference(base, preferenceEdge);
  expect(decoded.revision).toBe(1);
  expect(decoded.strength).toBe(Infinity);
  const noCurrent = { ...base };
  delete noCurrent.is_current;
  malformed(() => decodePreference(noCurrent, preferenceEdge));
});
