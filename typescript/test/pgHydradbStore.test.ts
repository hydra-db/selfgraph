import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PgHydraDBStore, SelfGraph, StoreError, type ValidationError } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { buildStore, checkSettings, settingsFromEnv } from "../src/runtime.js";

const OWNER_URI = process.env.SG_PG_HYDRADB_URI ?? process.env.PG_HYDRADB_URI;
const PROJECT = "3f2b8c1e-8f5c-4c2a-9d7e-1a2b3c4d5e6f";
const SETUP = readFileSync(new URL("../../tests/fixtures/pg_hydradb_work.sql", import.meta.url), "utf8");
const setup = (s: string): string => SETUP.replaceAll("__SCHEMA__", s).replaceAll("__PROJECT__", PROJECT);

async function owner(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const client = new pg.Client({ connectionString: OWNER_URI });
  await client.connect();
  try {
    const result = await client.query(sql, params.length ? params : undefined);
    return (Array.isArray(result) ? result.at(-1) : result).rows;
  } finally {
    await client.end();
  }
}

async function codeOf(call: () => Promise<unknown>): Promise<string> {
  try {
    await call();
  } catch (exc) {
    if (exc instanceof StoreError) return exc.code;
    throw exc;
  }
  throw new Error("no error");
}

it("a password in the uri query stays out of errors", () => {
  const store = new PgHydraDBStore("postgresql://127.0.0.1:1/app?user=reader&password=s3cr%23et", { graph: "work" });
  const refused = store.error(Object.assign(new Error("refused"), { code: "ECONNREFUSED", errno: -111 }));
  const rejected = store.error(
    Object.assign(new Error("password s3cr#et and s3cr%23et"), { code: "28P01", severity: "FATAL" }),
  );
  expect(refused.message).toBe("cannot reach Postgres at 'postgresql://127.0.0.1:1/app': connection refused");
  expect(() => new PgHydraDBStore("postgresql://reader:sec/ret@db/app", { graph: "work" })).toThrow(
    "unencoded character",
  );
  expect([rejected.code, rejected.message]).toEqual([
    "store_auth_failed",
    "Postgres rejected the login: password *** and ***",
  ]);
});

it("the postgres store needs a postgresql uri and a graph name", () => {
  const fail = (settings: Record<string, string>): ValidationError => {
    try {
      checkSettings(settingsFromEnv({ store: "postgres", ...settings }, {}));
    } catch (exc) {
      return exc as ValidationError;
    }
    throw new Error("accepted");
  };
  const badUri = fail({ uri: "bolt://reader:pw@h/db", database: "work" });
  const noGraph = fail({ uri: "postgresql://reader:pw@h/db" });
  expect([badUri.field, noGraph.field]).toEqual(["uri", "database"]);
  expect(badUri.message).toContain("expects a postgresql:// URI");
  expect(badUri.message).not.toContain("pw");
  expect(noGraph.message).toContain("needs the pg_hydradb graph name");
  const store = buildStore(
    settingsFromEnv({ store: "postgres", uri: "postgresql://reader:pw@h/db", database: "work" }, {}),
  );
  expect(store).toBeInstanceOf(PgHydraDBStore);
});

describe.skipIf(!OWNER_URI)("PgHydraDBStore", () => {
  let name = "";
  let reader = "";
  const graphs: SelfGraph[] = [];
  const open = (options = {}): SelfGraph => {
    const g = new SelfGraph(new PgHydraDBStore(reader, { graph: name, ...options }));
    graphs.push(g);
    return g;
  };

  beforeEach(async () => {
    name = `sg_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    await owner(setup(name));
    const url = new URL(OWNER_URI!);
    url.username = name;
    url.password = `pw-${name}`;
    reader = url.toString();
  });

  afterEach(async () => {
    for (const g of graphs.splice(0)) await g.close();
    await owner(`SELECT hydradb.drop_graph('${name}'); DROP SCHEMA ${name} CASCADE; DROP ROLE ${name};`);
  });

  it("retrieve from a question finds the rows that answer it", async () => {
    const result = await open().retrieve("who works at Acme");
    expect(result.seeds[0]!.id).toBe("company:acme");
    expect(result.context).toContain("GRAPH | Ann Lee -[WORKS_AT]-> Acme");
    expect(result.context).toContain("GRAPH | Chloé Durand -[WORKS_AT]-> Acme");
    expect(result.seeds.map((s) => s.id)).not.toContain("company:globex");
    expect("truncated" in result).toBe(false);
  });

  it("entity ids, neighbors, paths, and the schema draft read the tables", async () => {
    const g = open();
    expect((await g.entities.get("person:4"))!.name).toBe("4");
    expect((await g.entities.get(`project:${PROJECT}`))!.type).toBe("Project");
    const seeded = await g.retrieve(null, { entity_ids: ["person:1"], depth: 1 });
    expect(new Set(seeded.subgraph.entities.map((e) => e.id))).toEqual(
      new Set(["person:1", "person:2", "company:acme", `project:${PROJECT}`]),
    );
    const near = await g.neighbors("person:3");
    expect(near.neighbors.map((n) => [n.entity.id, n.distance])).toEqual([["company:acme", 1]]);
    expect(new Set(near.relations.map((r) => r.id))).toEqual(new Set(["relation:works_at:12", "relation:mentors:21"]));
    const path = await g.findPath("person:2", "company:acme", { direction: "both" });
    expect(path.steps.map((s) => [s.relation.type, s.entity.id])).toEqual([
      ["MENTORS", "person:1"],
      ["WORKS_AT", "company:acme"],
    ]);
    expect((await g.relations.get("relation:works_at:10"))!.to_entity).toBe("company:acme");
    const schema = await (g.store as PgHydraDBStore).draftSchema();
    expect(schema.entities.map((e) => e.name)).toEqual(["Company", "Person", "Project"]);
    const worksAt = schema.relations.find((r) => r.type === "WORKS_AT")!;
    expect([worksAt.from.types, worksAt.to.types]).toEqual([["Person"], ["Company"]]);
  });

  it("a row the application writes shows up on the next read", async () => {
    const g = open();
    expect((await g.retrieve("who works at Globex")).context).not.toContain("Dana");
    await owner(
      `INSERT INTO ${name}.people VALUES (5, 'Dana Wu'); INSERT INTO ${name}.employment VALUES (13, 5, 'globex')`,
    );
    expect((await g.retrieve("who works at Globex")).context).toContain("GRAPH | Dana Wu -[WORKS_AT]-> Globex");
  });

  it("writes and full scans are refused with a code", async () => {
    const g = open();
    expect(await codeOf(() => g.entities.create("Eve", "Person"))).toBe("read_only_store");
    expect(await codeOf(() => g.insert.facts({ entities: [{ type: "Person", name: "Eve" }] }))).toBe("read_only_store");
    expect(await codeOf(() => g.store.upsertNode("default", "Entity", "person:9", {}))).toBe("read_only_store");
    expect(await codeOf(() => g.entities.list())).toBe("unsupported_read");
    expect(await codeOf(() => g.runCypher("MATCH (n) RETURN n"))).toBe("unsupported_read");
    const grants = await owner(
      "SELECT DISTINCT privilege_type FROM information_schema.role_table_grants WHERE grantee = $1",
      [name],
    );
    expect(grants.map((row) => row.privilege_type)).toEqual(["SELECT"]);
  });

  it("a missing, paused, or unreadable graph fails to connect", async () => {
    expect(await codeOf(() => new PgHydraDBStore(reader, { graph: "no_such_graph" }).initialize())).toBe(
      "graph_unavailable",
    );
    await owner(`REVOKE SELECT ON ${name}.projects FROM ${name}`);
    const denied = await open()
      .store.initialize()
      .catch((exc: StoreError) => exc);
    expect([(denied as StoreError).code, (denied as StoreError).message]).toEqual([
      "graph_unavailable",
      `pg_hydradb graph '${name}' cannot be read by this login: grant SELECT on ${name}.projects`,
    ]);
    await owner(
      `GRANT SELECT ON ${name}.projects TO ${name}; ALTER TABLE ${name}.people ALTER COLUMN full_name TYPE text USING upper(full_name)`,
    );
    const paused = await open()
      .store.initialize()
      .catch((exc: StoreError) => exc);
    expect((paused as StoreError).code).toBe("graph_unavailable");
    expect((paused as StoreError).message).toContain("is paused");
  });

  it("edge cases of keys, labels, names, and first use", async () => {
    const [top, low] = [2n ** 63n - 1n, -(2n ** 63n)];
    await owner(
      `CREATE TABLE ${name}.big (id bigint PRIMARY KEY, name text); CREATE TABLE ${name}.relation (id bigint PRIMARY KEY, name text);
      CREATE TABLE ${name}.link (id bigint PRIMARY KEY, a bigint NOT NULL REFERENCES ${name}.big, b bigint NOT NULL REFERENCES ${name}.relation);
      INSERT INTO ${name}.big VALUES (${top}, 'Top'), (${low}, 'Low'); INSERT INTO ${name}.relation VALUES (1, 'Rel');
      INSERT INTO ${name}.link VALUES (${top}, ${top}, 1); INSERT INTO ${name}.people SELECT g, 'Annabelle ' || g FROM generate_series(50, 52) g;
      INSERT INTO ${name}.people VALUES (53, 'Ann'); GRANT SELECT ON ALL TABLES IN SCHEMA ${name} TO ${name};
      SELECT hydradb.create_graph('${name}_x', '[{"label": "big", "table": "${name}.big", "key": "id"},
        {"label": "relation", "table": "${name}.relation", "key": "id"}]', '[{"label": "relation", "table": "${name}.link",
        "key": "id", "source": "a", "source_label": "big", "target": "b", "target_label": "relation"}]')`,
    );
    const g = new SelfGraph(new PgHydraDBStore(reader, { graph: `${name}_x` }));
    graphs.push(g);
    expect((await g.entities.get(`big:${low}`))!.name).toBe("Low");
    expect((await g.neighbors(`big:${top}`)).neighbors.map((n) => n.entity.id)).toEqual(["relation:1"]);
    expect((await g.relations.get(`relation:relation:${top}`))!.to_entity).toBe("relation:1");
    expect(await g.entities.get(`big:${top + 1n}`)).toBeNull();
    await expect(new SelfGraph(g.store, { namespace: "tenant-b" }).entities.get(`big:${low}`)).rejects.toThrow(
      "serves namespace 'default', not 'tenant-b'",
    );
    const people = open({ seedLimit: 2 });
    expect((await people.entities.find("Ann")).map((m) => m.entity.id)).toEqual(["person:53"]);
    const later = new PgHydraDBStore(reader, { graph: `${name}_y` });
    expect(await codeOf(() => later.initialize())).toBe("graph_unavailable");
    await owner(
      `SELECT hydradb.create_graph('${name}_y', '[{"label": "person", "table": "${name}.people", "key": "id"}]',
        '[{"label": "prefers", "table": "${name}.mentorships", "key": "id", "source": "mentor_id",
        "source_label": "person", "target": "mentee_id", "target_label": "person"}]')`,
    );
    await expect(later.initialize()).rejects.toThrow("'PREFERS', which Self Graph reserves");
    const fresh = new PgHydraDBStore(reader, { graph: name });
    const found = await Promise.all([1, 2, 3, 53].map((i) => fresh.getNode("default", "Entity", `person:${i}`)));
    expect(found.map((p) => p!.name)).toEqual(["Ann Lee", "Bob Stone", "Chloé Durand", "Ann"]);
    await fresh.close();
    for (const g of graphs.splice(0)) await g.close();
    await owner(`SELECT hydradb.drop_graph('${name}_x'); SELECT hydradb.drop_graph('${name}_y')`);
  });

  it("a row a walk cut is walked alone after that", async () => {
    await owner(`INSERT INTO ${name}.people SELECT g, 'P' || g FROM generate_series(100, 5200) g`);
    await owner(`INSERT INTO ${name}.employment SELECT g, g, 'globex' FROM generate_series(100, 5200) g`);
    const g = open();
    await g.store.initialize();
    const walks: string[] = [];
    const store = g.store as unknown as { query: (sql: string, ...args: unknown[]) => Promise<unknown> };
    const query = store.query.bind(store);
    store.query = async (sql, ...args) => {
      if (sql.includes("reachable_edges")) walks.push(args[1] as string);
      return query(sql, ...args);
    };
    const first = await g.retrieve(null, { entity_ids: ["company:acme", "company:globex"], depth: 1 });
    const cold = walks.splice(0);
    const second = await g.retrieve(null, { entity_ids: ["company:acme", "company:globex"], depth: 1 });
    expect([first.truncated, second.truncated]).toEqual([true, true]);
    expect(walks).toContain('{"company": ["globex"]}');
    expect(walks.length).toBeLessThan(cold.length);
    walks.splice(0);
    expect((await g.neighbors("company:globex", { limit: 10_000 })).neighbors.length).toBeGreaterThanOrEqual(5000);
    expect(walks.filter((w) => w === '{"company": ["globex"]}')).toHaveLength(2);
    await g.store.close!();
    const laterPage = () =>
      g.store.matchEdges("default", { from_label: "Entity", to_in: ["company:globex"], skip: 500 });
    expect(await codeOf(laterPage)).toBe("store_closed");
  });

  it("the mcp server reads the graph from settings", async () => {
    await configure(settingsFromEnv({ store: "postgres", uri: reader, database: name, read_only: "true" }, {}));
    try {
      const found = await callTool("retrieve", { query: "who works at Acme" });
      expect((found.result as { context: string }).context).toContain("GRAPH | Ann Lee -[WORKS_AT]-> Acme");
    } finally {
      await close();
    }
  });

  it("a walk cut by pg_hydradb marks the result truncated", async () => {
    await owner(`INSERT INTO ${name}.people SELECT g, 'P' || g FROM generate_series(100, 5200) g`);
    await owner(`INSERT INTO ${name}.employment SELECT g, g, 'globex' FROM generate_series(100, 5200) g`);
    const g = open();
    const near = await g.neighbors("company:globex", { limit: 10_000 });
    expect(near.truncated).toBe(true);
    expect(near.neighbors.length).toBeGreaterThanOrEqual(5000);
    expect((await g.neighbors("company:acme")).truncated).toBe(false);
  });
});
