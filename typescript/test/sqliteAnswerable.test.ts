import { join } from "node:path";
import { expect, it } from "vitest";
import { type AnswerabilityReport, SelfGraph, SQLiteStore } from "../src/index.js";
import { tempDir } from "./helpers.js";

const sqlite = process.getBuiltinModule?.("node:sqlite") as typeof import("node:sqlite");
const dir = tempDir("selfgraph-answerable-");
const NAMES = [
  "Ann Lee",
  "ÀNN LEE",
  "New York Times",
  "Bank of America",
  "Café Noir",
  "Data Pipelines",
  "Won't Stop",
  "Ann's Bakery",
  "The Who",
  "C",
  "X Corp",
  "Acme",
  "Bob",
  "Cafes",
  "York",
  "Lee",
];
const TYPES = ["Person", "Company", "City", "DataSource"];
const RELATIONS = ["WORKS_AT", "LIVES_IN", "KNOWS", "OWNS"];
const WORDS = [
  ...NAMES.flatMap((n) => n.split(" ")),
  ...["people", "companies", "cities", "data sources", "works", "lives", "knows", "owner", "salary", "founded"],
  ...["role", "since", "the", "of", "where", "who", "in", "2021", "March", "3rd", "zorp", "employers", "funds"],
  ...["Fan", "3", "7", "backups", "nightly", "signs", "reports"],
];
const TEXTS = ["Backups run nightly at Acme.", "Ann Lee signs the reports.", "Bob funds the Café Noir."];
const SCHEMA = {
  entities: [
    { name: "Person", synonyms: ["employee"] },
    { name: "Company", synonyms: ["employer"], definitions: [{ name: "zorp", expression: "x" }] },
  ],
  relations: [{ type: "WORKS_AT", synonyms: ["employed by"] }, { type: "FUNDS" }],
};

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function sample<T>(rand: () => number, items: readonly T[], n: number): T[] {
  const pool = [...items];
  return Array.from({ length: Math.min(n, pool.length) }, () => pool.splice(Math.floor(rand() * pool.length), 1)[0]!);
}

async function build(rand: () => number, path: string): Promise<SelfGraph> {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  const g = new SelfGraph(new SQLiteStore(path), { namespace: "ans", schema: rand() < 0.5 ? SCHEMA : undefined });
  const entities = Array.from({ length: 8 + Math.floor(rand() * 23) }, (_, i) => ({
    name: rand() < 0.3 ? `${pick(NAMES)} ${i}` : pick(NAMES),
    type: pick(TYPES),
    ...(rand() < 0.3 ? { aliases: sample(rand, NAMES, 1 + Math.floor(rand() * 2)) } : {}),
    ...(rand() < 0.3 ? { properties: { [pick(["salary", "founded_year", "headcount"])]: 1 } } : {}),
  }));
  await g.insert.facts({ entities });
  const ids = (await g.entities.list({ limit: 1000 })).items.map((e) => e.id);
  const hub = pick(ids);
  const relations = Array.from({ length: 5 + Math.floor(rand() * 56) }, () => ({
    from_entity: pick(ids),
    type: pick(RELATIONS),
    to_entity: pick([...ids, "person:ghost", "company:nowhere"]),
    ...(rand() < 0.3 ? { properties: { [pick(["since", "role"])]: "x" } } : {}),
  }));
  if (rand() < 0.5) {
    await g.insert.facts({ entities: Array.from({ length: 55 }, (_, i) => ({ name: `Fan ${i}`, type: "Person" })) });
    for (let i = 0; i < 55; i++) relations.push({ from_entity: hub, type: "KNOWS", to_entity: `person:fan-${i}` });
  }
  await g.insert.facts({ relations }, { placeholders: true });
  for (const [i, text] of sample(rand, TEXTS, Math.floor(rand() * 4)).entries()) {
    await g.insert.text(text, { source_id: `t${i}`, facts: { entities: [], relations: [] } });
  }
  if (rand() < 0.3) await g.relations.delete(pick((await g.relations.list({ limit: 1000 })).items).id);
  return g;
}

async function reports(g: SelfGraph, rand: () => number): Promise<AnswerabilityReport[]> {
  const out: AnswerabilityReport[] = [];
  for (let n = 0; n < 40; n++) {
    const words = sample(rand, WORDS, 1 + Math.floor(rand() * 6));
    if (rand() < 0.2) {
      const fan = () => `Fan ${Math.floor(rand() * 10)}`;
      words.push(fan(), NAMES[Math.floor(rand() * NAMES.length)]!, fan());
    }
    const terms = rand() < 0.25 ? sample(rand, [...NAMES, ...WORDS], 1 + Math.floor(rand() * 3)) : undefined;
    const depth = 1 + Math.floor(rand() * 3);
    out.push(await g.checkAnswerable(`${words.join(" ")}?`, { terms, depth }));
  }
  return out;
}

it.skipIf(sqlite === undefined)("reads the answer-key index for the full scan's checkAnswerable report", async () => {
  for (let trial = 0; trial < 10; trial++) {
    const path = join(dir, `${trial}.sqlite`);
    const g = await build(random(trial + 1), path);
    const indexed = await reports(g, random(trial + 100));
    const store = g.store as unknown as Record<string, unknown>;
    store.answerCandidates = undefined;
    expect(await reports(g, random(trial + 100))).toEqual(indexed);
    delete store.answerCandidates;
    await g.close();
    const db = new sqlite.DatabaseSync(path);
    db.exec("DROP TABLE entity_terms");
    db.close();
    const reopened = new SelfGraph(new SQLiteStore(path), { namespace: "ans", schema: g.schema ?? undefined });
    expect(await reports(reopened, random(trial + 100))).toEqual(indexed);
    await reopened.close();
  }
});

it.skipIf(sqlite === undefined)("reads only the entities a term names on checkAnswerable", async () => {
  const store = new SQLiteStore(":memory:");
  const g = new SelfGraph(store, { namespace: "ans" });
  const people = Array.from({ length: 400 }, (_, i) => ({ name: `Person ${i}`, type: "Person" }));
  const knows = Array.from({ length: 45 }, (_, i) => ({
    from_entity: `person:person-${i * 9}`,
    type: "KNOWS",
    to_entity: "company:acme",
  }));
  await g.insert.facts({ entities: [...people, { name: "Acme", type: "Company" }], relations: knows });
  const spied = store as unknown as { rows?: (sql: string, params?: readonly unknown[]) => unknown[] };
  const rows = spied.rows!.bind(store);
  let read = 0;
  spied.rows = (sql, params) => {
    const out = rows(sql, params);
    read += out.length;
    return out;
  };
  const missing = await g.checkAnswerable("Where does Zorblax work?");
  const named = await g.checkAnswerable("Does Person 9 know Acme?");
  delete spied.rows;
  expect(read).toBeLessThan(160);
  expect(missing.verdict).toBe("not_answerable");
  expect(named.verdict).toBe("answerable");
  await g.close();
});

/**
 * Write to the nodes table as an SDK without the answer-key table does: add an entity, rename one, delete one.
 */
function oldWriter(path: string, name: string, drop: string[] = []): void {
  const db = new sqlite.DatabaseSync(path);
  for (const obj of drop) db.exec(`DROP ${obj.endsWith("dirty") ? "TABLE" : "TRIGGER"} IF EXISTS ${obj}`);
  const ids = db
    .prepare("SELECT id FROM nodes WHERE label = 'Entity' ORDER BY id")
    .all()
    .map((r) => r.id as string);
  const docOf = (id: string) => JSON.parse(db.prepare("SELECT doc FROM nodes WHERE id = ?").get(id)!.doc as string);
  const added = {
    ...docOf(ids[0]!),
    id: `person:${name.toLowerCase()}`,
    type: "Person",
    name,
    aliases: [`${name} Jr`],
  };
  db.prepare(
    "INSERT INTO nodes(ns, id, label, doc) VALUES (?, ?, 'Entity', ?) " +
      "ON CONFLICT(ns, id) DO UPDATE SET label = excluded.label, doc = excluded.doc",
  ).run("ans", added.id, JSON.stringify(added));
  db.prepare("UPDATE nodes SET doc = ? WHERE id = ?").run(
    JSON.stringify({ ...docOf(ids[1]!), name: `${name}son` }),
    ids[1]!,
  );
  db.prepare("DELETE FROM nodes WHERE id = ?").run(ids[0]!);
  db.close();
}

async function sameAsFullScan(path: string, read_only = false): Promise<string[]> {
  const g = new SelfGraph(new SQLiteStore(path, { read_only }), { namespace: "ans" });
  const questions = ["Zorblax", "Zorblax Jr", "Zorblaxson", "Plimby", "Plimbyson", "Acme", "Bob"].map(
    (n) => `Who is ${n}?`,
  );
  const indexed: AnswerabilityReport[] = [];
  for (const q of questions) indexed.push(await g.checkAnswerable(q));
  const store = g.store as unknown as Record<string, unknown>;
  store.answerCandidates = undefined;
  const full: AnswerabilityReport[] = [];
  for (const q of questions) full.push(await g.checkAnswerable(q));
  expect(indexed).toEqual(full);
  await g.close();
  return indexed.map((r) => r.verdict);
}

it.skipIf(sqlite === undefined)("sees on checkAnswerable the entities an older SDK wrote to the file", async () => {
  const path = join(dir, "old.sqlite");
  const g = new SelfGraph(new SQLiteStore(path), { namespace: "ans" });
  const people = ["Ann", "Bob", "Cy", "Di"].map((name) => ({ name, type: "Person" }));
  await g.insert.facts({ entities: [{ name: "Acme", type: "Company" }, ...people] });
  await g.checkAnswerable("Where is Acme?");
  oldWriter(path, "Zorblax");
  await g.close();
  expect((await sameAsFullScan(path, true)).slice(0, 3)).toEqual(["answerable", "answerable", "answerable"]);
  expect((await sameAsFullScan(path)).slice(0, 3)).toEqual(["answerable", "answerable", "answerable"]);
  const db = new sqlite.DatabaseSync(path);
  expect(db.prepare("SELECT count(*) AS n FROM entity_terms_dirty").get()!.n).toBe(0);
  expect(db.prepare("SELECT count(*) AS n FROM entity_terms WHERE id = 'person:zorblax'").get()!.n).toBeGreaterThan(0);
  db.close();
  oldWriter(path, "Plimby", [
    "entity_terms_insert",
    "entity_terms_update",
    "entity_terms_delete",
    "entity_terms_dirty",
  ]);
  expect((await sameAsFullScan(path)).slice(3)).toEqual([
    "answerable",
    "answerable",
    "not_answerable",
    "not_answerable",
  ]);
});
