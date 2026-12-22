import { join } from "node:path";

import { expect, it } from "vitest";
import { KuzuStore, SelfGraph, StoreError, ValidationError } from "../src/index.js";
import { checkedCypher } from "../src/runtime.js";
import { forEachStore, freshGraphs, tempDir } from "./helpers.js";

const dir = tempDir("sg-store-errors-");

await forEachStore("store errors", (spec) => {
  const open = freshGraphs(spec, "store_errors");
  it.runIf(spec.name === "kuzu").each(["x", "{}", "[]", "null", "missing_fields", "{", "numeric_type"])(
    "codes malformed stored document %s",
    async (doc) => {
      for (const edge of [false, true]) {
        const g = open();
        await g.entities.create("Ada", "Person");
        await g.entities.create("Bo", "Person");
        const rel = await g.relations.create("person:ada", "KNOWS", "person:bo");
        const id = edge ? rel.id : "person:ada";
        const query = edge
          ? "MATCH ()-[r:R]->() WHERE r.ns = $ns AND r.sid = $id SET r.doc = $doc"
          : "MATCH (n:N) WHERE n.ns = $ns AND n.id = $id SET n.doc = $doc";
        const stored =
          doc === "missing_fields"
            ? JSON.stringify({ id, ns: g.namespace })
            : doc === "numeric_type"
              ? JSON.stringify({ id, ns: g.namespace, type: 123, name: "Ada" })
              : doc;
        const kept = edge
          ? "MATCH ()-[r:R]->() WHERE r.ns = $ns AND r.sid = $id RETURN r.doc AS doc"
          : "MATCH (n:N) WHERE n.ns = $ns AND n.id = $id RETURN n.doc AS doc";
        const [intact] = (await g.runCypher(kept, { ns: g.namespace, id })).rows;
        await g.runCypher(query, {
          ns: g.namespace,
          id,
          doc: stored,
        });
        const reads = edge
          ? [() => g.relations.get(id), () => g.relations.list(), () => g.relations.versions(id)]
          : [() => g.entities.get(id), () => g.entities.list()];
        for (const read of reads) {
          await expect(read()).rejects.toBeInstanceOf(StoreError);
          await expect(read()).rejects.toMatchObject({
            code: "invalid_stored_data",
            field: "doc",
            message: expect.stringContaining(id),
          });
          await expect(read()).rejects.toMatchObject({ message: expect.stringContaining(g.namespace) });
        }
        expect((await checkedCypher(g, "MATCH (n:N) WHERE false RETURN n")).warnings).toEqual([]);
        await g.runCypher(query, { ns: g.namespace, id, doc: intact!.doc as string });
      }
    },
  );
  it.runIf(spec.name === "kuzu")("keeps stale key rows on a read-only store", async () => {
    const path = join(dir, "readonly-stale.kuzu");
    const g = new SelfGraph(new KuzuStore(path), { namespace: "sq" });
    await g.entities.create("Ann", "Person");
    await g.runCypher("MATCH (n:N) WHERE n.id = 'person:ann' DELETE n");
    await g.close();
    const store = new KuzuStore(path, { read_only: true });
    await store.initialize();
    expect(await store.entitiesMatching("sq", ["form:ann"])).toEqual([]);
    const ro = new SelfGraph(store, { namespace: "sq" });
    const exc = await checkedCypher(ro, "MATCH (p:Persn {name: 'ann'}) RETURN p").catch((e: unknown) => e);
    expect(exc).toBeInstanceOf(StoreError);
    expect(String(exc)).toContain("Persn");
    expect(String(exc)).not.toContain("refuses writes");
    await store.close();
  });
  it.runIf(["kuzu", "hydradb"].includes(spec.name))("codes certification surrogates without writing", async () => {
    const g = open();
    await g.entities.create("Ada", "Person");
    await g.entities.create("Bo", "Person");
    const rel = await g.relations.create("person:ada", "KNOWS", "person:bo");
    await expect(g.relations.certify(rel.id, { by: "a\ud83dlonely" })).rejects.toBeInstanceOf(ValidationError);
    await expect(g.relations.certify(rel.id, { by: "a\ud83dlonely" })).rejects.toMatchObject({
      code: "invalid_argument",
      field: "by",
      message: "certified_by cannot contain unpaired surrogate characters",
    });
    expect((await g.relations.get(rel.id))!.certified_by).toBeNull();
    expect((await g.relations.certify(rel.id, { by: "Ada 😀" })).certified_by).toBe("Ada 😀");
  });
  it.runIf(spec.name === "hydradb")("codes surrogates in the HydraDB size guard", async () => {
    const g = open();
    await expect(
      g.store.upsertNode(g.namespace, "Entity", "person:ada", { id: "person:ada", name: "a\ud83dlonely" }),
    ).rejects.toMatchObject({
      code: "invalid_argument",
      field: "name",
      message: "HydraDB write field 'name' cannot contain unpaired surrogate characters",
    });
  });
});
