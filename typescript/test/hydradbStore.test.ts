import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import { type GraphStore, HydraDBStore, SelfGraph, StoreError, TransientError } from "../src/index.js";
import { independentReads, preferencesAbout } from "../src/ops.js";
import type { GraphPrimitives } from "../src/protocols.js";
import {
  ANN_AT_ACME,
  forEachStore,
  HYDRADB_TOKEN,
  HYDRADB_URI,
  SINGLE_EMPLOYER,
  type StoreSpec,
  uniqueNs,
  worksAt,
} from "./helpers.js";

const props = (ns: string, id: string) => ({ id, ns, name: id });

function suite(spec: StoreSpec) {
  it.runIf(spec.name === "hydradb")("counts only the requested namespace in one edge read per drop", async () => {
    const store = spec.make() as HydraDBStore;
    const graph = new SelfGraph(store, { namespace: uniqueNs("drop_grouped") });
    const other = new SelfGraph(store, { namespace: uniqueNs("drop_other") });
    try {
      for (const g of [graph, other]) {
        const { relations } = await g.insert.facts(ANN_AT_ACME);
        await g.relations.update(relations[0]!.id, { set_properties: { role: "editor" } });
        const pref = await g.preferences.create("person:ann", "employer", "company:acme");
        await g.preferences.update(pref.id, { strength: 0.5 });
      }
      const queue = store as unknown as { exec: (query: string, params?: Record<string, unknown>) => Promise<unknown> };
      const execute = queue.exec.bind(store);
      const statements: string[] = [];
      queue.exec = (query, params) => {
        if (query.includes("count(*)") && query.includes("MATCH")) {
          statements.push(query);
          expect(query).toContain(".ns = $ns");
          expect(params?.ns).toBe(graph.namespace);
        }
        return execute(query, params);
      };
      const counts = { relations: 1, relation_history: 1, preferences: 1, preference_history: 1 };
      const preview = await graph.dropNamespace({ dry_run: true, confirm: graph.namespace });
      expect(preview).toMatchObject(counts);
      expect(await graph.dropNamespace()).toEqual({ ...preview, dry_run: false });
      expect((await graph.dropNamespace({ dry_run: true, confirm: graph.namespace })).nodes).toBe(0);
      expect(statements.filter((q) => q.includes("RELATES"))).toHaveLength(3);
      queue.exec = execute;
      expect(await other.dropNamespace()).toMatchObject(counts);
    } finally {
      await store.close();
    }
  });
  it.runIf(spec.name === "hydradb")("deletes every version of a batch of edges from each source", async () => {
    const store = spec.make() as HydraDBStore;
    const ns = uniqueNs("batched_delete");
    const sid = "relation:moved";
    const nodes = ["x:a", "x:b", "x:c", "x:d"];
    const edges = [
      [sid, 1, "x:a", "x:b"],
      [sid, 2, "x:a", "x:b"],
      [sid, 3, "x:c", "x:d"],
      ["relation:kept", 1, "x:a", "x:b"],
    ] as const;
    try {
      await store.initialize();
      for (const node of nodes) {
        await store.upsertNode(ns, "Entity", node, {
          ...props(ns, node),
          type: "X",
          aliases: [],
          external_ids_json: "{}",
          properties_json: "{}",
          source_count: 0,
          created_at: "2026-01-01T00:00:00+00:00",
          updated_at: "2026-01-01T00:00:00+00:00",
        });
      }
      for (const [id, revision, source, target] of edges) {
        const edge = { id, ns, revision, is_current: revision !== 1 || id !== sid };
        expect(await store.createEdge(ns, "LINK", "Entity", source, "Entity", target, edge)).toBe(true);
      }
      expect(await store.deleteEdgesFrom(ns, [sid, "relation:missing"], ["x:a", "x:c", "x:a"])).toBe(3);
      expect(await store.listEdgeVersions(ns, sid)).toEqual([]);
      expect(await store.listEdgeVersions(ns, "relation:kept")).toHaveLength(1);
    } finally {
      for (const node of nodes) await store.deleteNode(ns, "Entity", node);
      await store.close();
    }
  });

  it.runIf(spec.name === "hydradb")("counts per namespace reading one row per namespace, not per node", async () => {
    const store = spec.make() as HydraDBStore;
    const [first, second] = [uniqueNs("count"), uniqueNs("count_other")];
    const nodes: Record<string, string[]> = { [first]: ["x:a", "x:b", "x:c"], [second]: ["x:a", "x:b"] };
    const edges: Record<string, Array<[string, string, string, boolean]>> = {
      [first]: [
        ["r1", "x:a", "x:b", true],
        ["r2", "x:a", "x:c", false],
      ],
      [second]: [["r1", "x:a", "x:b", true]],
    };
    const raw = store as unknown as { _run: (...args: unknown[]) => Promise<{ rows: unknown[] }> };
    const runQuery = raw._run;
    const rowsRead: number[] = [];
    try {
      await store.initialize();
      for (const [ns, names] of Object.entries(nodes)) {
        for (const node of names) await store.upsertNode(ns, "Source", node, props(ns, node));
        await store.upsertNode(ns, "Profile", "p:one", props(ns, "p:one"));
      }
      for (const [ns, rows] of Object.entries(edges)) {
        for (const [id, source, target, current] of rows) {
          const edge = { id, ns, revision: 1, is_current: current };
          expect(await store.createEdge(ns, "LINK", "Source", source, "Source", target, edge)).toBe(true);
        }
      }
      const linked = { id: "r3", ns: first, revision: 1, is_current: true };
      expect(await store.createEdge(first, "LINK", "Profile", "p:one", "Source", "x:a", linked)).toBe(true);

      raw._run = async function (...args) {
        const res = await runQuery.apply(this, args);
        rowsRead.push(res.rows.length);
        return res;
      };
      const sources = await store.countNodesByNs("Source");
      const every = await store.countEdgesByNs("Source", "Source");
      raw._run = runQuery;
      expect([sources.get(first), sources.get(second)]).toEqual([3, 2]);
      expect([every.get(first), every.get(second)]).toEqual([2, 1]);
      expect(rowsRead).toEqual([sources.size, every.size]);
      const current = await store.countEdgesByNs("Source", "Source", { current_only: true });
      expect([current.get(first), current.get(second)]).toEqual([1, 1]);
      expect((await store.countNodesByNs("Profile")).get(first)).toBe(1);
      expect((await store.countEdgesByNs("Profile", "Source")).get(first)).toBe(1);
    } finally {
      raw._run = runQuery;
      for (const [ns, names] of Object.entries(nodes)) {
        for (const node of names) await store.deleteNode(ns, "Source", node);
        await store.deleteNode(ns, "Profile", "p:one");
      }
      await store.close();
    }
  });

  it.runIf(spec.name === "hydradb")("keeps parallel versions and namespace isolation in point reads", async () => {
    const store = spec.make();
    const namespaces = [uniqueNs("point"), uniqueNs("point_other")];
    const sid = "relation:shared";
    try {
      await store.initialize();
      for (const ns of namespaces) {
        for (const node of ["x:a", "x:b", "x:c", "x:d"]) {
          await store.upsertNode(ns, "Entity", node, {
            ...props(ns, node),
            type: "X",
            aliases: [],
            external_ids_json: "{}",
            properties_json: "{}",
            source_count: 0,
            created_at: "2026-01-01T00:00:00+00:00",
            updated_at: "2026-01-01T00:00:00+00:00",
          });
        }
        for (const [revision, source, target] of [
          [1, "x:a", "x:b"],
          [2, "x:a", "x:b"],
          [3, "x:c", "x:d"],
        ] as const) {
          expect(
            await store.createEdge(ns, "LINK", "Entity", source, "Entity", target, {
              id: sid,
              ns,
              revision,
              is_current: revision === 3,
            }),
          ).toBe(true);
        }
        for (const [id, current] of [
          ["relation:other", true],
          ["relation:retired", false],
        ] as const) {
          expect(
            await store.createEdge(ns, "LINK", "Entity", "x:a", "Entity", "x:b", {
              id,
              ns,
              revision: 1,
              is_current: current,
            }),
          ).toBe(true);
        }
      }
      for (const ns of namespaces) {
        const versions = await store.listEdgeVersions(ns, sid);
        expect(versions.map((v) => v.props.revision)).toEqual([1, 2, 3]);
        expect(versions.every((v) => v.props.ns === ns && v.props.id === sid)).toBe(true);
        const bulk = await store.edgeVersions!(ns, "Entity", "Entity", [sid, "relation:missing"]);
        expect(bulk?.map((v) => v.props.revision).sort()).toEqual([1, 2, 3]);
        expect(bulk?.every((v) => v.props.ns === ns && v.props.id === sid)).toBe(true);
        expect(await store.edgeVersions!(ns, "Source", "Entity", [sid])).toEqual([]);
        const current = await store.getCurrentEdge(ns, sid);
        expect(current?.props.revision).toBe(3);
        expect(current?.props.ns).toBe(ns);
        expect([current?.from_id, current?.to_id]).toEqual(["x:c", "x:d"]);
        expect(await store.getCurrentEdge(ns, "relation:retired")).toBeNull();
        expect(await store.listEdgeVersions(ns, "relation:retired")).toHaveLength(1);
        expect(await store.getCurrentEdge(ns, "relation:missing")).toBeNull();
        expect(await store.listEdgeVersions(ns, "relation:missing")).toEqual([]);
        expect(await store.deleteEdges(ns, sid)).toBe(3);
        expect(await store.listEdgeVersions(ns, sid)).toEqual([]);
        expect(await store.deleteEdges(ns, sid)).toBe(0);
        expect(await store.getCurrentEdge(ns, "relation:other")).not.toBeNull();
      }
    } finally {
      for (const ns of namespaces) {
        for (const node of ["x:a", "x:b", "x:c", "x:d"]) await store.deleteNode(ns, "Entity", node);
      }
      await store.close?.();
    }
  });

  it.each(["node", "edge", "update"])("uses the full HydraDB row budget for JSON blobs: %s", async (operation) => {
    if (spec.name !== "hydradb") return;
    const store = spec.make();
    const ns = uniqueNs("blob");
    const blob = `{"text":"${"x".repeat(1100 * 1024)}"}`;
    try {
      await store.initialize();
      await store.upsertNode(ns, "Source", "x:a", props(ns, "x:a"));
      await store.upsertNode(ns, "Source", "x:b", props(ns, "x:b"));
      const edge = { id: "e:blob", ns, revision: 1, is_current: true, properties_json: blob };
      let query: string;
      if (operation === "node") {
        await store.upsertNode(ns, "Source", "x:a", { ...props(ns, "x:a"), properties_json: blob });
        expect((await store.getNode(ns, "Source", "x:a"))?.properties_json).toBe(blob);
        query = "MATCH (n:Source {ns: $ns, sid: 'x:a'}) RETURN n.properties_json AS duplicate";
      } else {
        const initial = operation === "update" ? { ...edge, properties_json: "{}" } : edge;
        expect(await store.createEdge(ns, "LINK", "Source", "x:a", "Source", "x:b", initial)).toBe(true);
        if (operation === "update") await store.updateCurrentEdge(ns, "e:blob", { properties_json: blob });
        expect((await store.getCurrentEdge(ns, "e:blob"))?.props.properties_json).toBe(blob);
        query = "MATCH (:Source {ns: $ns})-[r:RELATES]->() RETURN r.properties_json AS duplicate";
      }
      expect((await store.runCypher(query, { ns })).rows).toEqual([{ duplicate: null }]);
      await store.deleteNode(ns, "Source", "x:a");
      await store.deleteNode(ns, "Source", "x:b");
    } finally {
      await store.close?.();
    }
  });

  it.runIf(spec.name === "hydradb")("runs a nested transaction's writes on another store", async () => {
    const [outer, inner]: GraphStore[] = [spec.make(), spec.make()];
    const ns = uniqueNs("queue");
    try {
      await outer.transaction(async (a) => {
        await a.upsertNode(ns, "Source", "x:outer", props(ns, "x:outer"));
        await inner.transaction((b) => b.upsertNode(ns, "Source", "x:inner", props(ns, "x:inner")));
      });
      const found = await Promise.all(["x:outer", "x:inner"].map((id) => outer.getNode(ns, "Source", id)));
      expect(found.map((n) => n !== null)).toEqual([true, true]);
    } finally {
      await outer.close?.();
      await inner.close?.();
    }
  });

  it.runIf(spec.name === "hydradb")("checks the label of an edge endpoint that is still queued", async () => {
    const store: GraphStore = spec.make();
    const ns = uniqueNs("queue");
    try {
      const [wrong, right] = await store.transaction(async (tx) => {
        await tx.upsertNode(ns, "Source", "x:a", props(ns, "x:a"));
        await tx.upsertNode(ns, "Profile", "x:b", props(ns, "x:b"));
        return [
          await tx.createEdge(ns, "KNOWS", "Source", "x:a", "Source", "x:b", { id: "e1", ns }),
          await tx.createEdge(ns, "KNOWS", "Source", "x:a", "Profile", "x:b", { id: "e2", ns }),
        ];
      });
      expect([wrong, right]).toEqual([false, true]);
      expect((await store.listEdgeVersions(ns, "e2")).map((e) => e.props.id)).toEqual(["e2"]);
    } finally {
      await store.close?.();
    }
  });

  it.runIf(spec.name === "hydradb")("leaves evidence unwritten when a write queued before it fails", async () => {
    const store: GraphStore = spec.make();
    const ns = uniqueNs("queue");
    const queue = store as unknown as { exec: (query: string, params?: unknown) => Promise<unknown> };
    const real = queue.exec.bind(store);
    try {
      queue.exec = (query, params) =>
        query.includes("SET n:Source") ? Promise.reject(new StoreError("write failed")) : real(query, params);
      await expect(
        store.transaction(async (tx) => {
          await tx.upsertNode(ns, "Source", "x:s", props(ns, "x:s"));
          await tx.upsertNode(ns, "Evidence", "x:e", { ...props(ns, "x:e"), target_id: "x:s" });
        }),
      ).rejects.toThrow(StoreError);
      queue.exec = real;
      expect(await store.getNode(ns, "Evidence", "x:e")).toBeNull();
    } finally {
      await store.close?.();
    }
  });

  it.runIf(spec.name === "hydradb")(
    "never leaves a relation with two current versions when an update of two relations is cut off between statements",
    async () => {
      const store: GraphStore = spec.make();
      const g = new SelfGraph(store, { namespace: uniqueNs("mixed_update") });
      const queue = store as unknown as {
        exec: (query: string, params?: { rows?: Record<string, unknown>[] }) => Promise<unknown>;
      };
      const real = queue.exec.bind(store);
      const dated = { from_entity: "t:a", type: "KNOWS", to_entity: "t:b", event_time: "2020-01-01T00:00:00+00:00" };
      const undated = { from_entity: "t:a", type: "KNOWS", to_entity: "t:c" };
      try {
        const entities = ["a", "b", "c"].map((n) => ({ type: "T", name: n, id: `t:${n}` }));
        const [a, b] = (await g.insert.facts({ entities, relations: [{ ...dated, properties: { k: 1 } }, undated] }))
          .relations;
        queue.exec = (query, params) =>
          (params?.rows ?? []).some((row) => row.sid === b!.id && row.is_current === false)
            ? Promise.reject(new StoreError("write failed"))
            : real(query, params);
        await expect(
          g.insert.facts({
            relations: [
              { ...dated, properties: { k: 2 } },
              { ...undated, event_time: "2021-01-01T00:00:00+00:00" },
            ],
          }),
        ).rejects.toThrow(StoreError);
        queue.exec = real;
        for (const rel of [a!, b!]) {
          const versions = await store.listEdgeVersions(g.namespace, rel.id);
          expect(versions.filter((v) => v.props.is_current).length, rel.id).toBeLessThanOrEqual(1);
        }
      } finally {
        queue.exec = real;
        await g.close();
      }
    },
  );

  it.runIf(spec.name === "hydradb")(
    "runs a current version after the retirements queued before it and not after other current versions",
    async () => {
      const store: GraphStore = spec.make();
      const g = new SelfGraph(store, {
        namespace: uniqueNs("retire_first"),
        schema: SINGLE_EMPLOYER,
        contradiction: "supersede",
      });
      const queue = store as unknown as {
        exec: (query: string, params?: { rows?: Record<string, unknown>[] }) => Promise<unknown>;
      };
      const real = queue.exec.bind(store);
      try {
        await g.insert.facts(ANN_AT_ACME);
        queue.exec = (query, params) =>
          (params?.rows ?? []).some((row) => row.invalidated_by)
            ? Promise.reject(new StoreError("write failed"))
            : real(query, params);
        await expect(g.insert.facts({ relations: [worksAt("person:ann", "company:globex", 2025)] })).rejects.toThrow(
          StoreError,
        );
        queue.exec = real;
        const current = (await g.relations.list({ from_entity: "person:ann" })).items.map((r) => r.to_entity);
        expect(current).toEqual(["company:acme"]);
      } finally {
        await g.close();
      }
      const other = spec.make();
      const ns = uniqueNs("queue");
      const writes = other as unknown as { exec: (query: string, params?: unknown) => Promise<unknown> };
      const exec = writes.exec.bind(other);
      const seen = { active: 0, peak: 0 };
      try {
        writes.exec = async (query, params) => {
          if (!query.includes("MERGE (a)-[r:")) return exec(query, params);
          seen.active += 1;
          seen.peak = Math.max(seen.peak, seen.active);
          try {
            await new Promise((resolve) => setTimeout(resolve, 50));
            return await exec(query, params);
          } finally {
            seen.active -= 1;
          }
        };
        await other.transaction(async (tx) => {
          for (const node of ["x:a", "x:b"]) await tx.upsertNode(ns, "Source", node, props(ns, node));
          for (let i = 0; i < 3; i++) {
            const edge = { id: `e${i}`, ns, revision: 1, is_current: true };
            await tx.createEdges(ns, "Source", "Source", [["KNOWS", "x:a", "x:b", edge]]);
          }
        });
        expect(seen.peak).toBe(3);
      } finally {
        writes.exec = exec;
        await other.close?.();
      }
    },
  );

  it.runIf(spec.name === "hydradb")("applies extra_label to the node", async () => {
    const store: GraphStore = spec.make();
    const ns = uniqueNs("queue");
    try {
      await store.transaction(async (tx) => {
        await tx.upsertNode(ns, "Source", "x:a", props(ns, "x:a"), { extra_label: "CustomLabel" });
      });
      const byPrimary = await store.getNode(ns, "Source", "x:a");
      const byExtra = await store.getNode(ns, "CustomLabel", "x:a");
      expect(byPrimary).not.toBeNull();
      expect(byExtra).not.toBeNull();
      expect(byExtra?.id).toBe("x:a");
    } finally {
      await store.close?.();
    }
  });

  it.runIf(spec.name === "hydradb")("writes entity types that are not HydraDB labels", async () => {
    const ns = uniqueNs("labels");
    const graph = new SelfGraph(spec.make(), { namespace: ns });
    try {
      await graph.initialize();
      for (const [name, type] of [
        ["Acme", "Big Co"],
        ["Delhi", "शहर"],
        ["Ada", "Person"],
        ["Bot", "Big-Co.v2"],
      ] as const) {
        await graph.entities.create(name, type);
      }
      const types = Object.fromEntries((await graph.entities.list()).items.map((e) => [e.id, e.type]));
      expect(types).toEqual({
        "big-co:acme": "Big Co",
        "शहर:delhi": "शहर",
        "person:ada": "Person",
        "big-co.v2:bot": "Big-Co.v2",
      });
      expect(await graph.store.getNode(ns, "Person", "person:ada")).not.toBeNull();
    } finally {
      await graph.close();
    }
  });
  it.runIf(spec.name === "hydradb")("keeps the lease for a write longer than the lease until it ends", async () => {
    const [first, second] = [spec.make() as HydraDBStore, spec.make() as HydraDBStore];
    for (const store of [first, second]) (store as unknown as { leaseMs: number }).leaseMs = 300;
    try {
      let held!: () => void;
      const holding = new Promise<void>((r) => {
        held = r;
      });
      let ended = 0;
      const holder = first.transaction(async () => {
        held();
        await new Promise((r) => setTimeout(r, 1000));
        ended = performance.now();
      });
      await holding;
      let taken = 0;
      await second.transaction(async () => {
        taken = performance.now();
      });
      await holder;
      expect(taken).toBeGreaterThan(ended);
    } finally {
      await first.close();
      await second.close();
    }
  });

  it.runIf(spec.name === "hydradb")("refuses the remaining writes of a write that lost its lease", async () => {
    const [store, thief] = [spec.make() as HydraDBStore, spec.make() as HydraDBStore];
    (store as unknown as { leaseMs: number }).leaseMs = 300;
    const lease = thief as unknown as {
      lease(): Promise<{ fence: number }>;
      setLease(fence: number, holder: string): Promise<boolean>;
      passLease(token: string, holder: string): Promise<boolean>;
    };
    const ns = uniqueNs("lease");
    try {
      const write = store.transaction(async (tx) => {
        await lease.setLease((await lease.lease()).fence + 1, "thief");
        await new Promise((r) => setTimeout(r, 300));
        await tx.upsertNode(ns, "Source", "x:late", props(ns, "x:late"));
      });
      await expect(write).rejects.toBeInstanceOf(TransientError);
      await expect(write).rejects.toMatchObject({ code: "write_conflict" });
      await lease.passLease("thief", "");
      expect(await store.getNode(ns, "Source", "x:late")).toBeNull();
    } finally {
      await store.close();
      await thief.close();
    }
  });

  it.runIf(spec.name === "hydradb")("refuses the writes of a write stalled past its lease", async () => {
    const store = spec.make() as HydraDBStore;
    (store as unknown as { leaseMs: number }).leaseMs = 300;
    const ns = uniqueNs("lease");
    const index = pathToFileURL(join(import.meta.dirname, "../dist/index.js")).href;
    const takeOver = `const { HydraDBStore } = await import(${JSON.stringify(index)});
const other = new HydraDBStore(process.env.SG_HYDRADB_URI, { auth: ["neo4j", process.env.SG_HYDRADB_TOKEN] });
other.leaseMs = 300;
await other.transaction((tx) => tx.upsertNode(${JSON.stringify(ns)}, "Source", "x:other", ${JSON.stringify(props(ns, "x:other"))}));
await other.close();`;
    try {
      const write = store.transaction(async (tx) => {
        const stall = spawnSync(process.execPath, ["--input-type=module", "-e", takeOver], {
          encoding: "utf8",
          env: { ...process.env, SG_HYDRADB_URI: HYDRADB_URI, SG_HYDRADB_TOKEN: HYDRADB_TOKEN },
        });
        expect(stall.stderr).toBe("");
        await tx.upsertNode(ns, "Source", "x:late", props(ns, "x:late"));
      });
      await expect(write).rejects.toMatchObject({ code: "write_conflict" });
      expect(await store.getNode(ns, "Source", "x:other")).not.toBeNull();
      expect(await store.getNode(ns, "Source", "x:late")).toBeNull();
    } finally {
      await store.close();
    }
  });

  it.runIf(spec.name === "hydradb")("handles empty list filters against HydraDB without query_failed", async () => {
    const ns = uniqueNs("empty");
    const g = new SelfGraph(spec.make(), { namespace: ns });
    try {
      await g.initialize();
      await g.entities.create("Ann", "Person");
      const rel = await g.relations.create("person:ann", "LINKS", "person:ann");
      const store = g.store as HydraDBStore;
      expect(await store.matchNodes(ns, "Entity", { any_of: { id: [] } })).toEqual([]);
      expect(await store.matchNodes(ns, "Entity", { any_of: { type: [] } })).toEqual([]);
      expect(await store.matchNodes(ns, "Entity", { any_of: { id: ["person:ann"], type: [] } })).toEqual([]);
      expect(await store.matchEdges(ns, { from_label: "Entity", from_in: [] })).toEqual([]);
      expect(await store.matchEdges(ns, { from_label: "Entity", to_in: [] })).toEqual([]);
      expect(await store.matchEdges(ns, { from_label: "Entity", from_id: "person:ann", to_in: [] })).toEqual([]);
      expect(await store.deleteEdgesFrom(ns, [], ["person:ann"])).toBe(0);
      expect(await store.deleteEdgesFrom(ns, ["r:1"], [])).toBe(0);
      expect((await g.entities.get("person:ann"))?.id).toBe("person:ann");
      expect((await g.relations.get(rel.id))?.id).toBe(rel.id);
    } finally {
      await g.close();
    }
  });
}

await forEachStore("HydraDB write queue", suite);

it("filters version reads after selecting sources", async () => {
  const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
  const queries: string[] = [];
  const driver = store as unknown as { exec: (query: string) => Promise<{ rows: unknown[] }> };
  driver.exec = async (query) => {
    queries.push(query);
    return { rows: [] };
  };
  try {
    await store.matchEdges("versions", { from_label: "Entity", to_label: "Entity", type: "KNOWS", current_only: true });
    await store.matchEdges("versions", { from_label: "Entity", to_label: "Entity", from_in: ["person:a"] });
    await store.getCurrentEdge("versions", "relation:a");
    await store.listEdgeVersions("versions", "relation:a");
    expect(await store.edgeVersions("versions", "Entity", "Entity", ["relation:b", "relation:a"])).toEqual([]);
  } finally {
    await store.close();
  }
  expect(queries).toHaveLength(6);
  const [current, history, byId, versionSeed, versions, batch] = queries;
  expect(current).toContain("(a:Entity {ns: $ns})");
  expect(current).toContain("NOT r.`ns` <> $eq0");
  expect(current).toContain("NOT r.`etype` <> $eq1");
  expect(current).toContain("NOT r.is_current <> true");
  expect(history).toContain("a.id IN $fiids_in");
  expect(history).toContain("NOT r.`ns` <> $eq0");
  expect(history).not.toContain("r.is_current");
  expect(byId).toContain("{sid: $sid}");
  expect(byId).toContain("NOT r.is_current <> true");
  expect(versionSeed).toContain("{sid: $sid}");
  expect(versions).toContain("a.id IN $sources");
  expect(versions).toContain("NOT r.`ns` <> $ns");
  expect(versions).toContain("[r:RELATES {sid: $sid}]");
  expect(versions).not.toContain("r.`sid`");
  expect(batch).toContain("r.sid IN $sids");
  expect(batch).toContain("RETURN a.id AS source");
});

it("writes retirements first in one statement per column set", async () => {
  const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
  const statements: boolean[][] = [];
  const driver = store as unknown as {
    exec: (query: string, params?: { rows?: Array<{ is_current: boolean }> }) => Promise<{ rows: unknown[] }>;
  };
  driver.exec = async (query, params) => {
    if (query.includes("MERGE (a)-[r:")) statements.push([...new Set(params!.rows!.map((r) => r.is_current))]);
    return { rows: [] };
  };
  const rows: Array<[string, string, string, Record<string, unknown>]> = [false, true].flatMap((current) =>
    Array.from({ length: 200 }, (_, i): [string, string, string, Record<string, unknown>] => [
      "KNOWS",
      "x:a",
      `x:${i}`,
      {
        id: `relation:${i}`,
        ns: "edges",
        revision: 1,
        is_current: current,
        ...(i % 2 ? { role: "dev" } : { since: 2020 }),
        ...(current ? {} : { invalidated_by: `relation:${i}` }),
      },
    ]),
  );
  try {
    await store.createEdges("edges", "Entity", "Entity", rows);
  } finally {
    await store.close();
  }
  expect(statements).toEqual([[false], [false], [true], [true]]);
});

describe("parallel reads", () => {
  it("waits for the whole group before raising a failure", async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let slowDone = false;
    const runner = { parallelReads: 4 } as unknown as GraphPrimitives;
    const task = independentReads(
      runner,
      async () => {
        throw new StoreError("read failed");
      },
      async () => {
        await released;
        slowDone = true;
        return "ok";
      },
    );
    const pending = Symbol("pending");
    const raced = await Promise.race([
      task.then(
        () => "settled",
        () => "settled",
      ),
      new Promise((resolve) => setTimeout(() => resolve(pending), 50)),
    ]);
    expect(raced).toBe(pending);
    expect(slowDone).toBe(false);
    release();
    await expect(task).rejects.toThrow("read failed");
    expect(slowDone).toBe(true);
  });

  it("returns current preference edges in id order", async () => {
    const runner = {
      matchNodes: async () => [{ id: "profile:p1" }],
      matchEdges: async () => [
        {
          from_id: "profile:p1",
          to_id: "person:x",
          type: "VALUES",
          props: { id: "preference:z", about_entity: "person:x" },
        },
        {
          from_id: "profile:p1",
          to_id: "person:x",
          type: "VALUES",
          props: { id: "preference:a", about_entity: "person:x" },
        },
      ],
    } as unknown as GraphPrimitives;
    const got = await preferencesAbout(runner, "ns", new Set(["person:x", "person:y"]));
    expect(got.map((e) => e.props.id)).toEqual(["preference:a", "preference:z"]);
  });
});

describe("HydraDB write queue failure", () => {
  it("rejects the transaction without an unhandled rejection when a queued write fails", async () => {
    const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
    const queue = store as unknown as {
      exec: (query: string, params?: unknown) => Promise<unknown>;
      holdWriters: (fn: () => Promise<unknown>) => Promise<unknown>;
    };
    queue.holdWriters = (fn) => fn();
    queue.exec = (query) =>
      query.includes("SET n:Source") ? Promise.reject(new StoreError("write failed")) : Promise.resolve({ rows: [] });
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
      await expect(store.transaction((tx) => tx.upsertNode("ns", "Source", "x:s", props("ns", "x:s")))).rejects.toThrow(
        "write failed",
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
      await store.close();
    }
  });
});
describe("empty list filters", () => {
  it("returns without running a query when a list filter is empty", async () => {
    const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
    const queries: string[] = [];
    const queue = store as unknown as { exec: (query: string, params?: unknown) => Promise<unknown> };
    queue.exec = (query) => {
      queries.push(query);
      return Promise.resolve({ rows: [] });
    };
    try {
      expect(await store.matchNodes("ns", "Entity", { any_of: { id: [] } })).toEqual([]);
      expect(await store.matchNodes("ns", "Entity", { any_of: { type: [] } })).toEqual([]);
      expect(await store.matchNodes("ns", "Entity", { any_of: { id: ["x:a"], type: [] } })).toEqual([]);
      expect(await store.matchEdges("ns", { from_label: "Entity", from_in: [] })).toEqual([]);
      expect(await store.matchEdges("ns", { from_label: "Entity", to_in: [] })).toEqual([]);
      expect(await store.matchEdges("ns", { from_label: "Entity", from_id: "x:a", to_in: [] })).toEqual([]);
      expect(await store.deleteEdgesFrom("ns", [], ["x:a"])).toBe(0);
      expect(await store.deleteEdgesFrom("ns", ["r:1"], [])).toBe(0);
    } finally {
      await store.close();
    }
    expect(queries).toEqual([]);
  });
});
