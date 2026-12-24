import type { AnswerabilityReport, SelfGraph } from "../src/index.js";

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

export function random(seed: number): () => number {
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

const VALUES = ["Café manager, companies", "won't report", "zorp\nanalyses 2021", 'York "signs" nightly', "３ funds"];

/**
 * Fill a random graph for checkAnswerable comparisons: names, aliases, properties, placeholders, a hub, passages.
 *
 * @param rand (() => number): the random source.
 * @param open ((schema: typeof SCHEMA | undefined) => SelfGraph): opens the graph to fill, with the schema picked.
 * @return (SelfGraph): the filled graph.
 */
export async function fillGraph(
  rand: () => number,
  open: (schema: typeof SCHEMA | undefined) => SelfGraph,
): Promise<SelfGraph> {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  const g = open(rand() < 0.5 ? SCHEMA : undefined);
  const entities = Array.from({ length: 8 + Math.floor(rand() * 23) }, (_, i) => ({
    name: rand() < 0.3 ? `${pick(NAMES)} ${i}` : pick(NAMES),
    type: pick(TYPES),
    ...(rand() < 0.3 ? { aliases: sample(rand, NAMES, 1 + Math.floor(rand() * 2)) } : {}),
    ...(rand() < 0.3 ? { properties: { [pick(["salary", "founded_year", "headcount"])]: pick([1, ...VALUES]) } } : {}),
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

export async function answerReports(g: SelfGraph, rand: () => number): Promise<AnswerabilityReport[]> {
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
