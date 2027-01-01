import { expect, it } from "vitest";
import type { Entity, EntityResolver, ResolutionDecision } from "../src/index.js";
import { DefaultResolver, SelfGraph } from "../src/index.js";
import type { ParsedEntityInput } from "../src/models.js";
import { forEachStore, freshGraphs } from "./helpers.js";

/**
 * Two resolvers that each wait a moment for the other writer before resolving, so both read before either writes.
 *
 * @return ([EntityResolver, EntityResolver]): one resolver per writer.
 */
function meeting(): [EntityResolver, EntityResolver] {
  const arrived = [false, false];
  const wake: (() => void)[] = [];
  const met = [new Promise<void>((r) => wake.push(r)), new Promise<void>((r) => wake.push(r))];
  const make = (self: number): EntityResolver => ({
    within_batch: false,
    async resolve(candidate: ParsedEntityInput, existing: readonly Entity[]): Promise<ResolutionDecision> {
      if (!arrived[self]) {
        arrived[self] = true;
        wake[self]!();
        await Promise.race([met[1 - self], new Promise((r) => setTimeout(r, 1000))]);
      }
      return new DefaultResolver().resolve(candidate, existing);
    },
  });
  return [make(0), make(1)];
}

const onCall = (who: string) => ({
  entities: [
    { type: "Person", name: who },
    { type: "Team", name: "Payments" },
  ],
  relations: [{ from_entity: `person:${who.toLowerCase()}`, type: "ON_CALL_FOR", to_entity: "team:payments" }],
});

const ONE_EMPLOYEE = {
  entities: [{ name: "Person" }, { name: "Company" }],
  relations: [{ type: "WORKS_AT", to: { types: ["Company"], max_count: 1 } }],
};

const joins = (who: string, alias: string) => ({
  entities: [
    { type: "Person", name: who },
    { type: "Company", name: "Acme", aliases: [alias] },
  ],
  relations: [{ from_entity: `person:${who.toLowerCase()}`, type: "WORKS_AT", to_entity: "company:acme" }],
});

await forEachStore("concurrent writers", (spec) => {
  const fresh = freshGraphs(spec, "writers");
  const server = spec.name === "neo4j" || spec.name === "memgraph";

  const write = (g: SelfGraph, who: string, resolver: EntityResolver | null = null) =>
    g.insert.text(`${who} is on call.`, { source_id: "oncall.md", replace_source: true, facts: onCall(who), resolver });
  const onCallNow = async (g: SelfGraph) =>
    (await g.relations.list({ to_entity: "team:payments" })).items.map((r) => r.from_entity).sort();

  it.runIf(server)("leaves one version current after concurrent replace_source writes", async () => {
    const g = fresh();
    await write(g, "Zed");
    const [a, b] = meeting();
    await Promise.all([write(g, "Ann", a), write(g, "Bob", b)]);
    expect(await onCallNow(g)).toHaveLength(1);
    await write(g, "Cat");
    expect(await onCallNow(g)).toEqual(["person:cat"]);
  });

  it.runIf(spec.name === "neo4j")("resolves a concurrent alias and name into one entity", async () => {
    const g = fresh();
    const [a, b] = meeting();
    await Promise.all([
      g.insert.facts(
        { entities: [{ type: "Company", name: "Northwind Holdings", aliases: ["NWH"] }] },
        { resolver: a },
      ),
      g.insert.facts({ entities: [{ type: "Company", name: "NWH", properties: { hq: "Oslo" } }] }, { resolver: b }),
    ]);
    expect((await g.entities.list()).items.map((e) => e.name)).toHaveLength(1);
  });

  it.runIf(spec.name === "neo4j")("creates the evidence index from concurrent initialize calls", async () => {
    const stores = Array.from({ length: 8 }, () => spec.make());
    try {
      for (let round = 0; round < 5; round++) {
        await stores[0]!.runCypher("DROP INDEX selfgraph_evidence_ns_target_id IF EXISTS");
        await Promise.all(stores.map((s) => s.initialize()));
      }
      const rows = (await stores[0]!.runCypher("SHOW INDEXES YIELD name")).rows;
      expect(rows.map((r) => r.name)).toContain("selfgraph_evidence_ns_target_id");
    } finally {
      await Promise.all(stores.map((s) => s.close?.()));
    }
  });

  it.runIf(server)("backfills edge keys from concurrent initialize calls", async () => {
    const g = fresh();
    await g.insert.facts({
      entities: Array.from({ length: 31 }, (_, i) => ({ type: "Thing", name: `t${i}` })),
      relations: Array.from({ length: 30 }, (_, i) => ({
        from_entity: `thing:t${i}`,
        type: "NEXT",
        to_entity: `thing:t${i + 1}`,
      })),
    });
    const stores = Array.from({ length: 8 }, () => spec.make());
    const forget = "MATCH (k:EdgeKey) WHERE k.ns = $ns OR (k.id = 'backfilled' AND k.ns = '') DELETE k";
    try {
      for (let round = 0; round < 5; round++) {
        await stores[0]!.runCypher(forget, { ns: g.namespace });
        await Promise.all(stores.map((s) => s.initialize()));
      }
      const rows = (await stores[0]!.runCypher("MATCH (k:EdgeKey {ns: $ns}) RETURN count(k) AS n", { ns: g.namespace }))
        .rows;
      expect(Number(rows[0]!.n)).toBe(30);
    } finally {
      await Promise.all(stores.map((s) => s.close?.()));
    }
  });

  it.runIf(spec.name === "falkordb")("makes a write on another store object wait for the running one", async () => {
    const first = fresh();
    const second = new SelfGraph(spec.make(), { namespace: first.namespace });
    try {
      await first.initialize();
      await second.initialize();
      let held!: () => void;
      let release!: () => void;
      const holding = new Promise<void>((r) => {
        held = r;
      });
      const released = new Promise<void>((r) => {
        release = r;
      });
      const holder = first.store.transaction(async () => {
        held();
        await released;
      });
      await holding;
      let done = false;
      const writer = second.insert.facts(onCall("Ann")).then(() => {
        done = true;
      });
      await new Promise((r) => setTimeout(r, 300));
      const waited = !done;
      release();
      await Promise.all([holder, writer]);
      expect(waited).toBe(true);
    } finally {
      await second.close();
    }
  });

  it.runIf(spec.name === "hydradb" || spec.name === "falkordb")(
    "keeps max_count and merges aliases for writers on two store objects",
    async () => {
      const options = { schema: ONE_EMPLOYEE, contradiction: "supersede" } as const;
      const first = fresh(options);
      const second = new SelfGraph(spec.make(), { namespace: first.namespace, ...options });
      try {
        await first.insert.facts({ entities: [{ type: "Company", name: "Acme" }] });
        const [a, b] = meeting();
        await Promise.all([
          first.insert.facts(joins("Ann", "Acme Inc"), { resolver: a }),
          second.insert.facts(joins("Bob", "Acme Corp"), { resolver: b }),
        ]);
        expect((await first.relations.list({ to_entity: "company:acme" })).items).toHaveLength(1);
        expect([...((await first.entities.get("company:acme"))?.aliases ?? [])].sort()).toEqual([
          "Acme Corp",
          "Acme Inc",
        ]);
      } finally {
        await second.close();
      }
    },
  );
});
