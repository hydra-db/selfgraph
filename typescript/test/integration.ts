import type { GraphStore } from "../src/index.js";
import { ids, TransientError } from "../src/index.js";
import type { CypherResult } from "../src/models.js";

export const concurrentWrite = (error: unknown): boolean =>
  error instanceof TransientError && String(error.cause).includes("concurrent write");
export const revisions = async (versions: Promise<readonly { revision: number; is_current: boolean }[]>) =>
  (await versions).map((v) => [v.revision, v.is_current]);

export const NOTE_WORDS = (
  "zebra quartz walnut falcon ember lotus marble nectar orchid pepper " +
  "raven saffron tundra velvet willow yarrow cobalt dahlia fennel garnet"
).split(" ");

export const NO_DELETES = {
  warnings: [],
  deleted_entities: 0,
  deleted_relation_versions: 0,
  deleted_decisions: 0,
  deleted_preference_versions: 0,
  restored_relations: 0,
};

export const FACTS = {
  entities: [
    { type: "Person", name: "Jane Doe", aliases: ["JD"], properties: { title: "CTO" } },
    { type: "Company", name: "Acme, Inc." },
    { type: "Database", name: "HydraDB" },
    { type: "Database", name: "Postgres" },
  ],
  relations: [
    { from_entity: "person:jane-doe", type: "works at", to_entity: "company:acme", properties: { since: 2020 } },
    { from_entity: "company:acme", type: "USES", to_entity: "database:hydradb" },
  ],
  preferences: [
    { subject_entity: "person:jane-doe", key: "database", value_entity: "database:hydradb", strength: 0.9 },
    { subject_entity: "person:jane-doe", stance: "disinterest", key: "database", value_entity: "database:postgres" },
  ],
  decisions: [
    {
      title: "Pick HydraDB",
      actor_entity: "person:jane-doe",
      steps: [ids.relationId("company:acme", "USES", "database:hydradb")],
      outcome_entity: "database:hydradb",
      alternative_entities: ["database:postgres"],
      rationale: "temporal history",
    },
  ],
} as const;

export type Raw = { _run: (query: string, params?: object) => Promise<CypherResult> };

/**
 * Read the ids of a namespace's stored edges and of its edge keys.
 *
 * @param store (GraphStore): the store.
 * @param ns (string): the namespace.
 * @param kuzu (boolean): whether the store is Kuzu, which keeps edge keys in table E.
 * @return (Promise<[Set<string>, Set<string>]>): the edge ids and the edge key ids.
 */
export async function edgeIdsAndKeys(
  store: GraphStore,
  ns: string,
  kuzu: boolean,
): Promise<[Set<string>, Set<string>]> {
  const raw = store as unknown as Raw;
  const edges = await raw._run(
    kuzu
      ? "MATCH ()-[r:R]->() WHERE r.ns = $ns AND r.sid IS NOT NULL RETURN r.sid AS id"
      : "MATCH ()-[r]->() WHERE r.ns = $ns AND r.id IS NOT NULL RETURN r.id AS id",
    { ns },
  );
  const keys = kuzu
    ? (await raw._run("MATCH (e:E) RETURN e.pk AS pk")).rows
        .map((r) => String(r.pk))
        .filter((k) => k.startsWith(`${ns}\u0000`))
        .map((k) => k.slice(ns.length + 1))
    : (await raw._run("MATCH (k:EdgeKey {ns: $ns}) RETURN k.id AS id", { ns })).rows.map((r) => String(r.id));
  return [new Set(edges.rows.map((r) => String(r.id))), new Set(keys)];
}

/**
 * Delete every edge key, as a graph stored before edge keys has none, or the key of one edge.
 *
 * @param store (GraphStore): the store.
 * @param kuzu (boolean): whether the store is Kuzu, which keeps edge keys in table E.
 * @param ns (string): the edge's namespace, when deleting one key.
 * @param id (string): the edge id, when deleting one key.
 */
export async function dropEdgeKeys(store: GraphStore, kuzu: boolean, ns?: string, id?: string): Promise<void> {
  const raw = store as unknown as Raw;
  if (id === undefined) await raw._run(kuzu ? "MATCH (e:E) DELETE e" : "MATCH (k:EdgeKey) DELETE k");
  else if (kuzu) await raw._run("MATCH (e:E {pk: $pk}) DELETE e", { pk: `${ns}\u0000${id}` });
  else await raw._run("MATCH (k:EdgeKey {id: $id, ns: $ns}) DELETE k", { id, ns });
}
