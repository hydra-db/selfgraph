import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { type GraphStore, HydraDBStore, SelfGraph, StoreError, TransientError } from "../src/index.js";
import { pyStr } from "../src/internal/py.js";
import { independentReads, preferencesAbout } from "../src/ops.js";
import type { GraphPrimitives, Props } from "../src/protocols.js";
import { surrogateKey } from "../src/stores/hydradb.js";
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

  it.runIf(spec.name === "hydradb")("scopes the unset probe and handles over 1024 relations", async () => {
    const store = spec.make() as HydraDBStore;
    const ns = uniqueNs("unset_batch");
    const removes: number[] = [];
    const driver = store as unknown as {
      exec: (query: string, params?: { rows?: unknown[] }) => Promise<{ rows: unknown[] }>;
    };
    const real = driver.exec.bind(store);
    driver.exec = async (query, params) => {
      if (query.includes(" REMOVE ")) removes.push(params!.rows!.length);
      return real(query, params);
    };
    try {
      await store.initialize();
      await store.upsertNode(ns, "Source", "x:a", props(ns, "x:a"));
      await store.upsertNode(ns, "Source", "x:b", props(ns, "x:b"));
      await store.createEdge(ns, "LINK", "Source", "x:a", "Source", "x:b", {
        id: "r:dated",
        ns,
        revision: 1,
        is_current: true,
        event_time: "2024-01-01T00:00:00+00:00",
      });
      await store.createEdges(ns, "Source", "Source", [
        ["LINK", "x:a", "x:b", { id: "r:plain", ns, revision: 1, is_current: true, event_time: null }],
      ]);
      const scoped = removes.length;
      removes.length = 0;
      await store.createEdges(
        ns,
        "Source",
        "Source",
        Array.from({ length: 1050 }, (_, i): [string, string, string, Props] => [
          "LINK",
          "x:a",
          "x:b",
          { id: `r:${i}`, ns, revision: 1, is_current: true, event_time: "2024-01-01T00:00:00+00:00" },
        ]),
      );
      removes.length = 0;
      await store.createEdges(
        ns,
        "Source",
        "Source",
        Array.from({ length: 1050 }, (_, i): [string, string, string, Props] => [
          "LINK",
          "x:a",
          "x:b",
          { id: `r:${i}`, ns, revision: 1, is_current: true, event_time: null },
        ]),
      );
      const first = (await store.getCurrentEdge(ns, "r:0"))!.props as Props;
      const last = (await store.getCurrentEdge(ns, "r:1049"))!.props as Props;
      const dated = (await store.getCurrentEdge(ns, "r:dated"))!.props as Props;
      expect(scoped).toBe(0);
      expect(removes).toEqual([1000, 50]);
      expect(first.event_time).toBeNull();
      expect(last.event_time).toBeNull();
      expect(dated.event_time).toBe("2024-01-01T00:00:00+00:00");

      removes.length = 0;
      await store.createEdges(ns, "Source", "Source", [
        ["LINK", "x:a", "x:b", { id: "r:dated", ns, revision: 2, is_current: true, event_time: null }],
      ]);
      expect(removes).toEqual([]);
      const revs = (await store.listEdgeVersions(ns, "r:dated")).map((r) => r.props as Props);
      expect(revs.sort((a, b) => (a.revision as number) - (b.revision as number)).map((r) => r.event_time)).toEqual([
        "2024-01-01T00:00:00+00:00",
        null,
      ]);

      removes.length = 0;
      await store.createEdges(ns, "Source", "Source", [
        ["LINK", "x:a", "x:b", { id: "r:dated", ns, revision: 1, is_current: true, event_time: null }],
      ]);
      expect(removes).toEqual([1]);
      const rev1 = (await store.listEdgeVersions(ns, "r:dated"))
        .map((r) => r.props as Props)
        .find((r) => r.revision === 1)!;
      expect(rev1.event_time).toBeNull();
    } finally {
      await store.close();
    }
  });
  it.runIf(spec.name === "hydradb")("keeps property IN lists exact past the index alternative limit", async () => {
    const store = spec.make() as HydraDBStore;
    const ns1 = uniqueNs("propin_match");
    const ns2 = uniqueNs("propin_delete");
    const ns3 = uniqueNs("propin_anyof");
    const runner = store as unknown as {
      _run: (query: string, params?: Props) => Promise<{ rows: Record<string, unknown>[] }>;
    };
    const keyCount = async (ns: string) =>
      Number((await runner._run("MATCH (k:_SgEntityKey) WHERE k.ns = $ns RETURN count(*) AS c", { ns })).rows[0]!.c);
    try {
      await store.initialize();
      const keys = Array.from({ length: 256 }, (_, i) => `plain:item${i}`);
      const last = keys.reduce((a, b) => (surrogateKey(ns1, a) > surrogateKey(ns1, b) ? a : b));
      const entityProps = (ns: string, id: string, name: string, extra: Props = {}): Props => ({
        id,
        ns,
        name,
        type: "T",
        aliases: [],
        external_ids_json: "{}",
        properties_json: "{}",
        source_count: 0,
        created_at: "2026-01-01T00:00:00+00:00",
        updated_at: "2026-01-01T00:00:00+00:00",
        ...extra,
      });
      const hit = `thing:${last.slice(6)}`;
      await store.upsertNode(ns1, "Entity", hit, entityProps(ns1, hit, hit.slice(6)));
      const solo = await store.entitiesMatching(ns1, [last]);
      const grouped = await store.entitiesMatching(ns1, keys);
      expect(solo.map((d) => d.id)).toEqual([hit]);
      expect(grouped.map((d) => d.id)).toEqual([hit]);

      const ids = Array.from({ length: 1300 }, (_, i) => `thing:e${i}`);
      const row = (id: string): [string, Props] => [id, entityProps(ns2, id, id.slice(6))];
      await store.upsertNodes(ns2, "Entity", ids.slice(0, 650).map(row));
      await store.upsertNodes(ns2, "Entity", ids.slice(650).map(row));
      expect(await keyCount(ns2)).toBe(2600);
      await store.deleteNodes(ns2, "Entity", ids.slice(0, 1024));
      expect(await keyCount(ns2)).toBe(552);
      await store.deleteNodes(ns2, "Entity", ids.slice(1024));
      expect(await keyCount(ns2)).toBe(0);

      await store.upsertNodes(ns3, "Entity", [
        ["thing:t0", entityProps(ns3, "thing:t0", "t0", { type: "T0", rank: 0 })],
        ["thing:t519", entityProps(ns3, "thing:t519", "t519", { type: "T519", rank: 179 })],
        ["thing:other", entityProps(ns3, "thing:other", "other", { type: "Other", rank: 999 })],
        ["thing:norank", entityProps(ns3, "thing:norank", "norank", { type: "Other" })],
      ]);
      const idsOf = (rows: Props[]) => rows.map((d) => String(d.id)).sort();
      expect(
        idsOf(await store.matchNodes(ns3, "Entity", { any_of: { type: [...Array<string>(512).fill("T0"), "T519"] } })),
      ).toEqual(["thing:t0", "thing:t519"]);
      expect(
        idsOf(
          await store.matchNodes(ns3, "Entity", {
            any_of: { type: Array.from({ length: 520 }, (_, i) => `T${i}`) },
          }),
        ),
      ).toEqual(["thing:t0", "thing:t519"]);
      expect(
        idsOf(await store.matchNodes(ns3, "Entity", { any_of: { rank: Array.from({ length: 180 }, (_, i) => i) } })),
      ).toEqual(["thing:t0", "thing:t519"]);
    } finally {
      for (const ns of [ns1, ns2, ns3]) {
        await store.deleteNodesBy(ns, "Entity", {}).catch(() => 0);
        await store.deleteNodesBy(ns, "_SgEntityKey", {}).catch(() => 0);
      }
      await store.close();
    }
  });
  it.runIf(spec.name === "hydradb")("drops a namespace holding a thousand parallel edge versions", async () => {
    const store = spec.make() as HydraDBStore;
    const g = new SelfGraph(store, { namespace: uniqueNs("drop1005") });
    const rest = new SelfGraph(store, { namespace: uniqueNs("drop1005_other") });
    const entities = [
      { name: "A", type: "T", id: "t:a" },
      { name: "B", type: "T", id: "t:b" },
    ];
    try {
      await g.insert.facts({ entities });
      await rest.insert.facts({
        entities,
        relations: [{ id: "relation:o", from_entity: "t:a", type: "KNOWS", to_entity: "t:b" }],
      });
      await store.createEdges(
        g.namespace,
        "Entity",
        "Entity",
        Array.from({ length: 1005 }, (_, i): [string, string, string, Props] => [
          "KNOWS",
          "t:a",
          "t:b",
          { id: "relation:p", ns: g.namespace, revision: i + 1, is_current: i + 1 === 1005 },
        ]),
      );
      const listed = new Map((await g.namespaces()).map((info) => [info.namespace, info]));
      expect(listed.get(g.namespace)).toMatchObject({ entities: 2, relations: 1 });
      expect((await store.countEdgesByNs("Entity", "Entity")).get(g.namespace)).toBe(1005);
      expect((await store.countEdgesByNs("Entity", "Entity", { current_only: true })).get(g.namespace)).toBe(1);
      const preview = await g.dropNamespace({ dry_run: true, confirm: g.namespace });
      expect(preview).toMatchObject({ entities: 2, relations: 1, relation_history: 1004 });
      expect(await g.dropNamespace()).toMatchObject({ relations: 1, relation_history: 1004 });
      expect(await g.dropNamespace({ dry_run: true, confirm: g.namespace })).toMatchObject({
        nodes: 0,
        entities: 0,
        relations: 0,
        relation_history: 0,
      });
      expect(await rest.dropNamespace({ dry_run: true, confirm: rest.namespace })).toMatchObject({
        entities: 2,
        relations: 1,
        relation_history: 0,
      });
    } finally {
      for (const graph of [g, rest]) {
        await graph.dropNamespace().catch(() => undefined);
      }
      await store.close();
    }
  });
}

await forEachStore("HydraDB write queue", suite);

describe("namespace edge counts", () => {
  it("use filter predicates and labelled endpoints, never edge property equality", async () => {
    const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
    const results = [
      {
        rows: [
          { ns: "work", c: 5 },
          { ns: null, c: 9 },
        ],
      },
      { rows: [{ ns: "work", c: 2 }] },
      {
        rows: [
          { fl: "Entity", tl: "Entity", active: true, n: 1 },
          { fl: "Entity", tl: "Entity", active: null, n: 4 },
        ],
      },
    ];
    const calls: { query: string; params?: Record<string, unknown> }[] = [];
    const driver = store as unknown as {
      exec: (query: string, params?: Record<string, unknown>) => Promise<{ rows: unknown[] }>;
    };
    let next = 0;
    driver.exec = async (query, params) => {
      calls.push({ query, params });
      return results[next++]!;
    };
    try {
      const every = await store.countEdgesByNs("Entity", "Entity");
      const current = await store.countEdgesByNs("Entity", "Entity", { current_only: true });
      const versions = await store.countEdgeVersionsInNs("work");
      expect(every.get("work")).toBe(5);
      expect(every.size).toBe(1);
      expect(current.get("work")).toBe(2);
      expect(versions).toEqual([
        ["Entity", "Entity", true, 1],
        ["Entity", "Entity", false, 4],
      ]);
    } finally {
      await store.close();
    }
    const relPropEquality = /\br\.`?[A-Za-z_][A-Za-z0-9_]*`?\s*=/;
    for (const { query } of calls) expect(query).not.toMatch(relPropEquality);
    const [every, current, versions] = calls.map((call) => call.query);
    expect(every).toContain("MATCH (:Entity)-[r:RELATES]->(:Entity)");
    expect(every).toContain("NOT r.`fl` <> $from_label");
    expect(every).toContain("NOT r.`tl` <> $to_label");
    expect(every).not.toContain("is_current");
    expect(calls[0]!.params).toEqual({ from_label: "Entity", to_label: "Entity" });
    expect(current).toContain("NOT r.`is_current` <> $current");
    expect(calls[1]!.params?.current).toBe(true);
    expect(versions).toContain("MATCH (a)-[r:RELATES]->()");
    expect(versions).toContain("a.ns = $ns");
    expect(versions).toContain("NOT r.`ns` <> $ns");
    expect(calls[2]!.params).toEqual({ ns: "work" });
  });
});
describe("property IN lists", () => {
  it("dedupe and batch inside the index alternative limit", async () => {
    const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
    const calls: { query: string; params?: Record<string, unknown> }[] = [];
    const driver = store as unknown as {
      exec: (query: string, params?: Record<string, unknown>) => Promise<{ rows: unknown[] }>;
    };
    driver.exec = async (query, params) => {
      calls.push({ query, params });
      return { rows: [] };
    };
    try {
      await store.entitiesMatching(
        "ns",
        Array.from({ length: 256 }, (_, i) => `plain:item${i}`),
      );
      await store.deleteNodes("ns", "Entity", [...Array.from({ length: 1024 }, (_, i) => `e:${i}`), "e:0", "e:1"]);
      await store.deleteNodes("ns", "Entity", ["e:0", "e:1", "e:2", "e:3", "e:4"]);
      await store.matchNodes("ns", "Entity", { any_of: { type: [...Array<string>(512).fill("T0"), "T1"] } });
      await store.matchNodes("ns", "Entity", { any_of: { type: Array.from({ length: 513 }, (_, i) => `T${i}`) } });
      await store.matchNodes("ns", "Entity", { any_of: { rank: Array.from({ length: 170 }, (_, i) => i) } });
      await store.matchNodes("ns", "Entity", { any_of: { rank: Array.from({ length: 171 }, (_, i) => i) } });
      await store.matchNodes("ns", "Entity", { any_of: { flag: [1, true, 1, true] } });
    } finally {
      await store.close();
    }
    const keyLookups = calls.filter((c) => c.query.includes("k.key IN $keys")).map((c) => c.params?.keys as unknown[]);
    expect(keyLookups.map((batch) => batch.length)).toEqual([170, 86]);
    const keyDeletes = calls
      .filter((c) => c.query.includes("k.eid IN $iids") && c.query.includes("DETACH DELETE"))
      .map((c) => c.params?.iids as unknown[]);
    expect(keyDeletes.map((batch) => batch.length)).toEqual([170, 170, 170, 170, 170, 170, 4]);
    const probes = calls.filter((c) => c.query.includes("RETURN k.id AS id LIMIT"));
    expect(probes).toHaveLength(1);
    expect((probes[0]!.params!.iids as unknown[]).length).toBe(5);
    expect(calls.some((c) => c.query.includes("UNWIND $rows"))).toBe(true);
    const matches = calls.filter((c) => c.query.includes("RETURN n.doc"));
    const [dup, over, rank, rankOver, flag] = matches.map((c) => ({ q: c.query, p: c.params! }));
    expect(dup.q).toContain("n.`type` IN $in0");
    expect(dup.q).not.toContain("NOT (NOT");
    expect(dup.p.in0).toEqual(["T0", "T1"]);
    expect(over.q).toContain("NOT (NOT n.`type` IN $in0)");
    expect((over.p.in0 as unknown[]).length).toBe(513);
    expect(rank.q).toContain("n.`rank` IN $in0");
    expect(rank.q).not.toContain("NOT (NOT");
    expect(rankOver.q).toContain("NOT (NOT n.`rank` IN $in0)");
    expect(flag.p.in0).toEqual([1, true]);
  });
});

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
describe("createEdges unset batching", () => {
  it("scopes and batches the unset probes and removes", async () => {
    const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
    const calls: [string, Record<string, unknown>][] = [];
    const exec = vi
      .spyOn(store as unknown as { exec: (q: string, p?: unknown) => Promise<unknown> }, "exec")
      .mockImplementation((q, p) => {
        calls.push([q, (p ?? {}) as Record<string, unknown>]);
        return Promise.resolve(
          q.includes("IS NOT NULL")
            ? {
                rows: [
                  ...Array.from({ length: 1050 }, (_, i) => ({
                    fa: "x:a",
                    etype: "LINKS",
                    tb: "x:b",
                    sid: `relation:${i}`,
                    revision: 1,
                  })),
                  { fa: "x:c", etype: "LINKS", tb: "x:d", sid: null, revision: null },
                ],
              }
            : { rows: [] },
        );
      });
    const rows: [string, string, string, Props][] = Array.from({ length: 1050 }, (_, i) => [
      "LINKS",
      "x:a",
      "x:b",
      { id: `relation:${i}`, ns: "edges", revision: 1, event_time: null },
    ]);
    rows.push(["LINKS", "x:c", "x:d", { ns: "edges", event_time: null }]);
    try {
      await store.createEdges("edges", "Entity", "Entity", rows);
    } finally {
      await store.close();
    }
    const probes = calls.filter(([q]) => q.includes("IS NOT NULL"));
    const scoped = probes.filter(([q]) => q.includes("r.sid IN $sids"));
    expect(scoped.map(([, p]) => (p.sids as unknown[]).length)).toEqual([1000, 50]);
    for (const [q, p] of scoped) {
      expect(q).toContain("NOT (NOT r.sid IN $sids)");
      expect(q).toContain("NOT (NOT r.revision IN $revs)");
      expect(p.ns).toBe("edges");
      expect(p.revs).toEqual([1]);
      expect("ids" in p).toBe(false);
    }
    const unscoped = probes.filter(([q]) => !q.includes("r.sid IN $sids"));
    expect(unscoped).toHaveLength(1);
    expect((unscoped[0]![1].sources as unknown[]).length).toBe(1);
    expect(unscoped[0]![1].ns).toBe("edges");
    expect("sids" in unscoped[0]![1]).toBe(false);
    expect("revs" in unscoped[0]![1]).toBe(false);
    const removes = calls.filter(([q]) => q.includes(" REMOVE "));
    expect(removes.map(([, p]) => (p.rows as unknown[]).length)).toEqual([1000, 50, 1]);
    exec.mockRestore();
  });

  it("removes unset keys only for the edges that exist", async () => {
    const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
    const stored: Props[] = [];
    const probes: [string, Record<string, unknown>][] = [];
    const removes: Props[][] = [];
    const exec = vi
      .spyOn(store as unknown as { exec: (q: string, p?: unknown) => Promise<unknown> }, "exec")
      .mockImplementation((q, p) => {
        if (q.includes("IS NOT NULL")) {
          probes.push([q, (p ?? {}) as Record<string, unknown>]);
          return Promise.resolve({ rows: [...stored] });
        }
        if (q.includes(" REMOVE ")) removes.push((p as { rows: Props[] }).rows);
        return Promise.resolve({ rows: [] });
      });
    const rel = (id: string, revision: number): [string, string, string, Props] => [
      "LINKS",
      "x:a",
      "x:b",
      { id, ns: "edges", revision, event_time: null },
    ];
    try {
      await store.createEdges("edges", "Entity", "Entity", [rel("rel:1", 2)]);
      const [query, params] = probes.at(-1)!;
      expect(query).toContain("NOT (NOT r.sid IN $sids)");
      expect(query).toContain("NOT (NOT r.revision IN $revs)");
      expect(params.ns).toBe("edges");
      expect(params.sids).toEqual(["rel:1"]);
      expect(params.revs).toEqual([2]);
      expect(removes).toEqual([]);

      stored.push({ fa: "x:a", etype: "LINKS", tb: "x:b", sid: "rel:1", revision: 1 });
      await store.createEdges("edges", "Entity", "Entity", [rel("rel:1", 2), rel("rel:2", 1)]);
      expect(removes).toEqual([]);

      stored.push({ fa: "x:a", etype: "LINKS", tb: "x:b", sid: "rel:2", revision: 1 });
      await store.createEdges("edges", "Entity", "Entity", [rel("rel:1", 2), rel("rel:2", 1), rel("rel:3", 1)]);
      expect(removes).toEqual([
        [
          {
            f: surrogateKey("edges", "x:a"),
            t: surrogateKey("edges", "x:b"),
            id: surrogateKey("edges", `x:a|LINKS|x:b|rel:2|${pyStr(1)}`),
          },
        ],
      ]);
    } finally {
      await store.close();
    }
    exec.mockRestore();
  });
});
