import { expect, it, vi } from "vitest";
import { NotFoundError } from "../src/index.js";
import { L_ENTITY, L_STEP, L_TRACE } from "../src/labels.js";
import { countStoreWrites, forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "step-ids");
  it.each([false, true])("reuses scanned decisions with deleteAfterScan=%s", async (deleteAfterScan) => {
    const g = open();
    const keep = await g.decisions.create("Approve invoice");
    const other = await g.decisions.create("Reject invoice");
    g.store.iterNodes = undefined;
    const match = g.store.matchNodes.bind(g.store);
    const decisionReadSizes: number[] = [];
    vi.spyOn(g.store, "matchNodes").mockImplementation(async (ns, label, options) => {
      const rows = await match(ns, label, options);
      if (label === L_TRACE && rows.length) {
        decisionReadSizes.push(rows.length);
        if (deleteAfterScan && decisionReadSizes.length === 1) await g.decisions.delete(other.id);
      }
      return rows;
    });
    const result = await g.retrieve("invoice");
    expect(decisionReadSizes).toEqual([2]);
    const ids = result.subgraph.decisions.map((d) => d.id);
    expect(ids).toContain(keep.id);
    if (!deleteAfterScan) expect(ids).toContain(other.id);
  });

  it("never stores an outcome as an alternative too", async () => {
    const g = open();
    await g.entities.create("Neo4j", "Company");
    await g.entities.create("Core", "Team");
    const both = { outcome_entity: "company:neo4j", alternative_entities: ["Company:Neo4j", "team:core"] };
    const refused = expect.objectContaining({
      message: "alternative_entities lists the outcome_entity 'company:neo4j'; list only the entities not chosen",
      field: "alternative_entities",
    });
    await expect(g.decisions.create("Pick", both)).rejects.toEqual(refused);
    const dec = await g.decisions.create("Pick", { alternative_entities: ["company:neo4j", "team:core"] });
    await expect(g.decisions.update(dec.id, { outcome_entity: "company:neo4j" })).rejects.toEqual(refused);
    for (const facts of [
      { title: "Pick", outcome_entity: "company:neo4j" },
      { title: "Pick again", ...both },
    ]) {
      const res = await g.insert.facts({ decisions: [facts] });
      const stored = res.decisions[0]!;
      expect([stored.outcome_entity, stored.alternative_entities]).toEqual(["company:neo4j", ["team:core"]]);
      expect(res.warnings.map((w) => [w.code, w.message])).toEqual([
        [
          "outcome_in_alternatives",
          `decision ${stored.id} listed its outcome company:neo4j as an alternative, so that alternative was dropped`,
        ],
      ]);
    }
  });

  for (const steps of [null, [1], [0, 1, 2], [1, 0]]) {
    it.runIf(!spec.transactional)(
      `keeps the steps of a decision update cut off at any write after a retry, steps ${JSON.stringify(steps)}`,
      async () => {
        const build = async () => {
          const g = open();
          for (const [name, type] of [
            ["HydraDB", "Company"],
            ["Neo4j", "Company"],
            ["Temporal", "Feature"],
            ["Core", "Team"],
          ] as const) {
            await g.entities.create(name, type);
          }
          const rels = [
            await g.relations.create("company:hydradb", "REQUIRES", "feature:temporal"),
            await g.relations.create("team:core", "SELECTED", "company:hydradb"),
            await g.relations.create("team:core", "REJECTED", "company:neo4j"),
          ];
          await g.decisions.create("Pick", {
            id: "decision:d1",
            steps: [rels[0]!.id, rels[1]!.id],
            actor_entity: "team:core",
            outcome_entity: "company:hydradb",
            alternative_entities: ["company:neo4j"],
            rationale: "old",
          });
          const picked = steps === null ? {} : { steps: steps.map((i) => rels[i]!.id) };
          return { g, change: { rationale: "new", ...picked } };
        };
        const state = async (g: ReturnType<typeof open>) => {
          const edges = [];
          for (const [from_label, to_label] of [
            [L_STEP, L_ENTITY],
            [L_TRACE, L_STEP],
            [L_TRACE, L_ENTITY],
            [L_ENTITY, L_TRACE],
          ] as const) {
            edges.push(...(await g.store.matchEdges(g.namespace, { from_label, to_label })));
          }
          const { created_at, updated_at, ...decision } = (await g.decisions.get("decision:d1"))!;
          return {
            decision,
            step_nodes: (await g.store.matchNodes(g.namespace, L_STEP)).map((n) => n.id as string).sort(),
            links: edges.map((e) => `${e.type} ${e.from_id} ${e.to_id}`).sort(),
          };
        };
        const clean = await build();
        const writes = await countStoreWrites(clean.g, null, async () => {
          await clean.g.decisions.update("decision:d1", clean.change);
        });
        const whole = await state(clean.g);
        expect(whole.decision.rationale).toBe("new");
        expect(whole.decision.steps).toHaveLength(steps === null ? 2 : steps.length);
        for (let cut = 0; cut < writes.length; cut++) {
          const { g, change } = await build();
          await countStoreWrites(g, cut, async () => {
            await expect(g.decisions.update("decision:d1", change)).rejects.toThrow("connection lost");
          });
          await g.decisions.update("decision:d1", change);
          expect(await state(g), `cut at write ${cut}: ${writes[cut]}`).toEqual(whole);
        }
      },
    );
  }
  const deleteSetup = async (target: "relation" | "entity") => {
    const g = open();
    for (const name of ["Acme", "Beta", "Gamma"]) await g.entities.create(name, "Org");
    await g.entities.create("Bob", "Person");
    const first = await g.relations.create("org:acme", "OWNS", "org:beta");
    const second = await g.relations.create("org:acme", "OWNS", "org:gamma");
    await g.decisions.create("Buy", { id: "decision:d1", steps: [first.id, second.id], actor_entity: "person:bob" });
    const remove = () => {
      if (target === "relation") return g.relations.delete(first.id);
      return g.entities.delete("org:beta");
    };
    return { g, remove };
  };
  const leftAfterDelete = async (g: ReturnType<typeof open>) => ({
    decisions: (await g.decisions.list()).items.map((d) => d.id),
    step_nodes: (await g.store.matchNodes(g.namespace, L_STEP)).map((n) => n.id as string).sort(),
    relations: (await g.relations.list()).items.map((r) => r.id).sort(),
    entities: (await g.entities.list()).items.map((e) => e.id).sort(),
  });
  for (const target of ["relation", "entity"] as const) {
    it.runIf(!spec.transactional)(
      `leaves no decision behind when a ${target} delete is cut off at any write and retried`,
      async () => {
        const clean = await deleteSetup(target);
        const writes = await countStoreWrites(clean.g, null, async () => {
          await clean.remove();
        });
        const whole = await leftAfterDelete(clean.g);
        expect(whole.decisions).toEqual([]);
        expect(whole.step_nodes).toEqual([]);
        for (let cut = 0; cut < writes.length; cut++) {
          const { g, remove } = await deleteSetup(target);
          await countStoreWrites(g, cut, async () => {
            await expect(remove()).rejects.toThrow("connection lost");
          });
          await remove().catch((error) => {
            if (!(error instanceof NotFoundError)) throw error;
          });
          expect(await leftAfterDelete(g), `cut at write ${cut}: ${writes[cut]}`).toEqual(whole);
        }
      },
    );
  }
  for (const target of ["relation", "entity"] as const) {
    it.runIf(!spec.transactional)(
      `removes the steps and counts the decision when a ${target} delete is retried after the trace node is gone`,
      async () => {
        const { g, remove } = await deleteSetup(target);
        let traceGone = false;
        const store = g.store as unknown as Record<
          string,
          (ns: string, label: string, ...rest: unknown[]) => Promise<void>
        >;
        const spies = ["deleteNode", "deleteNodes"].map((name) => {
          const real = store[name]!.bind(g.store);
          return vi.spyOn(store, name).mockImplementation(async (ns, label, ...rest) => {
            if (label === L_STEP && traceGone) throw new Error("connection lost");
            await real(ns, label, ...rest);
            if (label === L_TRACE) traceGone = true;
          });
        });
        try {
          await expect(remove()).rejects.toThrow("connection lost");
        } finally {
          for (const spy of spies) spy.mockRestore();
        }
        expect(await g.decisions.get("decision:d1")).toBeNull();
        expect((await leftAfterDelete(g)).step_nodes).not.toEqual([]);
        expect((await remove()).deleted_decisions).toBe(1);
        expect((await leftAfterDelete(g)).step_nodes).toEqual([]);
      },
    );
  }
  it.runIf(!spec.transactional)(
    "drops the alternative when an entity delete is cut off at any write and retried",
    async () => {
      const build = async () => {
        const g = open();
        await g.entities.create("Core", "Team");
        for (const name of ["Hydradb", "Neo4j", "Other"]) await g.entities.create(name, "Company");
        await g.decisions.create("Pick a store", {
          id: "decision:d1",
          actor_entity: "team:core",
          outcome_entity: "company:hydradb",
          alternative_entities: ["company:neo4j", "company:other"],
        });
        return g;
      };
      const clean = await build();
      const writes = await countStoreWrites(clean, null, async () => {
        await clean.entities.delete("company:neo4j");
      });
      const whole = (await clean.decisions.get("decision:d1"))!.alternative_entities;
      expect(whole).toEqual(["company:other"]);
      for (let cut = 0; cut < writes.length; cut++) {
        const g = await build();
        await countStoreWrites(g, cut, async () => {
          await expect(g.entities.delete("company:neo4j")).rejects.toThrow("connection lost");
        });
        await g.entities.delete("company:neo4j").catch((error) => {
          if (!(error instanceof NotFoundError)) throw error;
        });
        const after = (await g.decisions.get("decision:d1"))!.alternative_entities;
        expect(after, `cut at write ${cut}: ${writes[cut]}`).toEqual(whole);
        expect((await g.decisions.update("decision:d1", { rationale: "later" })).rationale).toBe("later");
      }
    },
  );
}

await forEachStore("decision step ids", suite);
