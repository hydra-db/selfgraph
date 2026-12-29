import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, expect, it, vi } from "vitest";

import {
  type Extraction,
  ids,
  KuzuStore,
  type Reranker,
  type RetrievalResult,
  type Schema,
  type SearchResult,
  SelfGraph,
  type SelfGraphOptions,
} from "../src/index.js";
import { comparePy } from "../src/internal/py.js";
import { callTool, close, configure } from "../src/mcp.js";
import { passageDocs, remember } from "../src/retrieval.js";
import { DEFAULT_SETTINGS } from "../src/runtime.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir, tempKuzu } from "./helpers.js";

const SIGNATURE = { signature: "def chargeCard(card)", path: "billing/cards.py" };
const CODE = [
  { id: "function:billing.chargecard", type: "Function", name: "chargeCard", properties: SIGNATURE },
  { id: "function:billing.charge_card", type: "Function", name: "charge_card" },
  { id: "file:billing", type: "File", name: "billing/cards.py" },
];

const reranker: Reranker = { score: async (_query, texts) => texts.map((t) => t.length) };
const scores = (result: SearchResult) => result.hits.map((h) => h.score);
const descending = (values: number[]) => [...values].sort((a, b) => b - a);

beforeAll(buildCli);

it("retrieve, search and runCypher take a signal and reject with its reason once it fires", async () => {
  const g = new SelfGraph(new KuzuStore(join(tempDir("sg-signal-"), "g.kuzu")));
  try {
    await g.insert.facts({ entities: CODE });
    const calls = [
      (signal: AbortSignal) => g.retrieve("charge card", { signal }),
      (signal: AbortSignal) => g.search("charge card", { signal }),
      (signal: AbortSignal) => g.runCypher("MATCH (n) RETURN count(n) AS n", null, { signal }),
    ];
    for (const call of calls) {
      await call(new AbortController().signal);
      await expect(call(AbortSignal.abort(new Error("stopped before")))).rejects.toThrow("stopped before");
      const abort = new AbortController();
      const running = call(abort.signal);
      abort.abort(new Error("stopped while running"));
      await expect(running).rejects.toThrow("stopped while running");
    }
    await expect(g.search("charge", { signal: "stop" } as never)).rejects.toMatchObject({ field: "signal" });
  } finally {
    await g.close();
  }
});

it("prints the search hits from the CLI", () => {
  const kuzu = ["--store", "kuzu", "--uri", join(tempDir("sg-search-"), "cli.kuzu")];
  const env = { env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined } };
  expect(runCli([...kuzu, "insert", "facts", "-"], { ...env, input: JSON.stringify({ entities: CODE }) }).code).toBe(0);
  const found = runCli(
    [...kuzu, "search", "charge", "card", "--kind", "entity", "--type", "Function", "--k", "1"],
    env,
  );
  expect([found.code, (found.out as SearchResult).hits.map((h) => [h.id, h.passage])]).toEqual([
    0,
    [["function:billing.charge_card", null]],
  ]);
});

it("passes explain from the CLI and MCP", async () => {
  const kuzu = ["--store", "kuzu", "--uri", join(tempDir("sg-explain-"), "cli.kuzu")];
  const env = { env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined } };
  expect(runCli([...kuzu, "insert", "facts", "-"], { ...env, input: JSON.stringify({ entities: CODE }) }).code).toBe(0);
  const parts = (rows: Array<{ parts?: object }>) => rows.every((r) => r.parts && "words" in r.parts);
  const searched = runCli([...kuzu, "search", "charge", "card", "--explain"], env).out as SearchResult;
  expect(parts(searched.hits)).toBe(true);
  const retrieved = runCli([...kuzu, "retrieve", "charge", "card", "--explain"], env).out as RetrievalResult;
  expect(parts(retrieved.seeds)).toBe(true);
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-explain-mcp-") });
  try {
    expect((await callTool("insert_facts", { facts: { entities: CODE } })).isError).toBe(false);
    const hits = ((await callTool("search", { query: "charge card", explain: true })).result as SearchResult).hits;
    expect(parts(hits)).toBe(true);
    const seeds = async (explain: boolean) =>
      ((await callTool("retrieve", { query: "charge card", explain })).result as RetrievalResult).seeds;
    expect((await seeds(true)).length).toBeGreaterThan(0);
    expect((await seeds(true)).map((s) => Object.keys(s).sort())).toEqual(
      (await seeds(false)).map(() => ["id", "matched", "parts", "score"]),
    );
    expect((await seeds(false)).map((s) => Object.keys(s).sort())).toEqual(
      (await seeds(false)).map(() => ["id", "matched", "score"]),
    );
  } finally {
    await close();
  }
}, 120_000);

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "search");
  const codeGraph = async (options: SelfGraphOptions = {}): Promise<SelfGraph> => {
    const g = open(options);
    await g.insert.facts({ entities: CODE });
    for (const source of ["note", "copy"])
      await g.insert.text("Ann charges every card on Monday.", { source_id: source });
    return g;
  };

  const agentGraph = async (): Promise<SelfGraph> => {
    const data = new URL("../../benchmarks/agent/data/", import.meta.url);
    const schema = JSON.parse(readFileSync(new URL("schema.json", data), "utf8")) as Schema;
    const facts = JSON.parse(readFileSync(new URL("facts.json", data), "utf8")) as Extraction;
    const g = open({ schema, contradiction: "supersede" });
    await g.insert.facts(facts);
    return g;
  };

  it("search and retrieve find a one-character CJK query", async () => {
    const g = open();
    await g.insert.text("猫が好きです。", {
      source_id: "note",
      facts: { entities: [{ type: "Person", name: "Taro" }] },
    });
    expect((await g.search("猫")).hits.map((h) => [h.kind, h.matched])).toEqual([["passage", ["猫"]]]);
    expect((await g.retrieve("猫")).context).toContain("猫が好きです。");
  });

  it("a one-character query counts every use alike", async () => {
    for (const [query, texts] of [
      ["猫", ["猫 猫咪", "猫咪 猫咪"]],
      ["カ", ["カタカナ", "ｶﾀｶﾅ"]],
      ["人", ["人。人工のもの", "人。大工のもの"]],
    ] as const) {
      const g = open();
      for (const [i, text] of texts.entries()) {
        await g.insert.text(text, { source_id: `s${i}`, facts: { entities: [], relations: [] } });
      }
      const scores = (await g.search(query, { kinds: ["passage"] })).hits.map((h) => h.score);
      expect([scores.length, scores[0]], query).toEqual([2, scores[1]]);
      expect(scores[0]).toBeGreaterThan(0);
    }
  });

  it("keeps question words inside words and covers lone characters", async () => {
    const g = open();
    const passages = ["ผ้าฝ้ายราคาสองร้อยบาท", "张伟住在北京", "田中太郎は東京の会社で働いています"];
    for (const [i, text] of passages.entries())
      await g.insert.text(text, { source_id: `p${i}`, facts: { entities: [], relations: [] } });
    await g.insert.facts({ entities: ["张伟", "田中太郎", "အောင်ကျော်"].map((name) => ({ type: "Person", name })) });
    const questions = [
      "ผ้าไหมราคาเท่าไหร่",
      "อาคารไหม้เมื่อไหร่",
      "အောင်ကျော်ဘာသာဘာသင်သလဲ",
      "张伟教几何吗",
      "张伟住哪里？",
      "田中太郎はどこで働いていますか？",
    ];
    const reports = [];
    for (const q of questions) reports.push(await g.checkAnswerable(q));
    expect(reports.map((r) => [r.verdict, ...r.terms.map((t) => `${t.term}:${t.status}`)])).toEqual([
      ["not_answerable", "ผ้าไหมราคา:missing"],
      ["not_answerable", "อาคารไหม้:missing"],
      ["partial", "အောင်ကျော်:entity", "ဘာသာဘာသင်:missing"],
      ["partial", "张伟:entity", "教几何:missing"],
      ["answerable", "张伟:entity", "住:passage"],
      ["answerable", "田中太郎:entity", "働:passage"],
    ]);
  });

  it("tuned defaults keep the q19 dependency chain at budget", async () => {
    const g = await agentGraph();
    const res = await g.retrieve("If Keyring is unavailable, which systems are affected, directly or indirectly?", {
      numbered: true,
      budget_tokens: 110,
    });
    expect(res.context).toContain("Dockside -[DEPENDS_ON]-> Atlas Gateway");
  });

  it("corpus statistics count each section identity", async () => {
    const same = "# Keyring\n## Export pipeline\nnightly invoice job runs.";
    const other = "# Atlas\n## Export pipeline\nnightly invoice job runs.";
    const query = "keyring atlas export pipeline invoice";
    const score = async (docs: [string, string][]): Promise<number[]> => {
      const g = open();
      for (const [body, source] of docs) await g.insert.text(body, { source_id: source, chunking: "markdown" });
      return (await g.search(query, { kinds: ["passage"] })).hits.map((h) => h.score);
    };
    expect(
      await score([
        [same, "a"],
        [same, "b"],
      ]),
    ).not.toEqual(
      await score([
        [same, "a"],
        [other, "b"],
      ]),
    );
  });

  it("phrase bonus needs the words next to each other in one sentence as written", async () => {
    const g = open();
    const texts: Record<string, string> = {
      phrase: "Rotate the API key monthly.",
      break: "API. Key rotation.",
      ordered: "API key rotation.",
      reversed: "Rotation API key.",
      camel: "apiKey unrelated vaultToken.",
      twin: "vaultToken unrelated apiKey.",
    };
    for (const [source, text] of Object.entries(texts)) await g.insert.text(text, { source_id: source });
    const scoresOf = async (query: string): Promise<Record<string, number>> =>
      Object.fromEntries(
        (await g.search(query, { kinds: ["passage"] })).hits.map((h) => [h.passage!.source_id, h.score]),
      );
    const plain = await scoresOf("api key");
    expect(plain.phrase).toBeGreaterThan(plain.break);
    const camel = await scoresOf("apiKey rotation");
    expect(camel.ordered).toBeGreaterThan(camel.reversed);
    const split = open();
    await split.insert.text("api key rotation.", { source_id: "b" });
    await split.insert.text("rotation api key.", { source_id: "a" });
    expect((await split.retrieve("apiKey rotation")).context.split("\n")[0]).toBe("SOURCE | api key rotation.");
    const vault = await scoresOf("key vault");
    expect(vault.camel).toBe(vault.twin);
    await g.insert.text("alpha\u00adBeta notes.", { source_id: "soft" });
    const soft = (await g.search("alpha beta", { kinds: ["passage"] })).hits;
    expect(soft.map((h) => [h.passage!.source_id, h.matched])).toEqual([["soft", ["alpha", "beta"]]]);
  });

  it("finds an emoji name and Arabic words with or without the article", async () => {
    const g = open();
    await g.entities.create("🚀🔥", "Project");
    const none = { entities: [], relations: [] };
    await g.insert.text("مدرسة كبيرة", { source_id: "bare", facts: none });
    await g.insert.text("زرت المدرسة", { source_id: "article", facts: none });
    expect((await g.search("🚀🔥", { kinds: ["entity"] })).hits.map((h) => h.id)).toEqual([
      ids.entityId("Project", "🚀🔥"),
    ]);
    for (const query of ["مدرسة", "المدرسة", "بالمدرسة"]) {
      const found = (await g.search(query, { kinds: ["passage"] })).hits;
      expect(found.map((h) => h.passage!.source_id).sort()).toEqual(["article", "bare"]);
    }
  });

  it("says a query of stopwords has no terms in search and retrieve", async () => {
    const g = open();
    await g.entities.create("Ann Lee", "Person");
    for (const query of ["where is it", "what is a", "I", "?!", "."]) {
      const reasons = [(await g.search(query)).reason, (await g.retrieve(query)).reason];
      expect(reasons, query).toEqual(["no_terms", "no_terms"]);
    }
    expect((await g.search("\u{1f680}")).reason).toBe("no_matches");
    expect([(await g.search("zebra")).reason, (await g.retrieve("zebra")).reason]).toEqual([
      "no_matches",
      "no_seeds_matched",
    ]);
  });

  it("numbers only the passages with number_passages_only", async () => {
    const g = open();
    const facts = {
      entities: [
        { type: "Person", name: "Ann Lee" },
        { type: "Company", name: "Acme" },
      ],
      relations: [{ from_entity: "person:ann-lee", type: "WORKS_AT", to_entity: "company:acme" }],
    };
    await g.insert.text("Ann Lee works at Acme.", { source_id: "note", facts });
    const found = await g.retrieve("Ann Lee", { numbered: 3, number_passages_only: true });
    expect(found.evidence!.map((e) => [e.n, e.kind])).toEqual([[3, "passage"]]);
    const graph = found.context_records.filter((r) => r.kind !== "passage");
    expect(graph.length > 0 && graph.every((r) => r.n === null)).toBe(true);
  });

  it("says the query matches only entities stored later", async () => {
    const g = open();
    await g.entities.create("Ann Lee", "Person");
    expect((await g.retrieve("Ann Lee", { as_of: "1999-01-01" })).reason).toBe("stored_later");
    expect((await g.retrieve("zebra", { as_of: "1999-01-01" })).reason).toBe("no_seeds_matched");
    await g.insert.facts({ decisions: [{ title: "Deploy on Fridays" }] });
    await g.insert.text("Lunch is at noon.", { source_id: "note", facts: { entities: [], relations: [] } });
    for (const query of ["deploy", "lunch"]) {
      expect((await g.retrieve(query, { as_of: "1999-01-01" })).reason, query).toBe("stored_later");
    }
    const embed = async (texts: string[]) => texts.map((t) => (/Car|automobile/.test(t) ? [1, 0] : [0, 1]));
    const cars = open({ embedder: { embed } });
    await cars.entities.create("Car", "Thing");
    for (const [query, reason] of [
      ["automobile", "stored_later"],
      ["zebra", "no_seeds_matched"],
    ] as const) {
      expect((await cars.retrieve(query, { seeds: "embeddings", as_of: "1999-01-01" })).reason).toBe(reason);
    }
  });

  it("search types include schema subtypes", async () => {
    const g = open({
      schema: { entities: [{ name: "Person" }, { name: "Manager", parent: "Person" }, { name: "Place" }] },
    });
    await g.insert.facts({ entities: ["Person", "Manager", "Place"].map((type) => ({ type, name: `Ann ${type}` })) });
    const ids = async (type: string) => (await g.search("ann", { types: [type] })).hits.map((h) => h.id).sort();
    expect(await ids("person")).toEqual(["manager:ann-manager", "person:ann-person"]);
    expect(await ids("Manager")).toEqual(["manager:ann-manager"]);
  });

  it("search reranks the hits on one scale", async () => {
    const g = await codeGraph({ reranker });
    const custom = await g.search("charge card");
    expect([custom.tiers.rerank, custom.hits[0]!.id]).toEqual(["custom", "function:billing.chargecard"]);
    const off = await g.search("Monday charges", { rerank: "off" });
    const lexical = await g.search("Monday charges", { rerank: "lexical" });
    expect(lexical.tiers).toEqual({ seeds: "bm25", rerank: "lexical" });
    expect(lexical.hits.map((h) => h.id).sort()).toEqual(off.hits.map((h) => h.id).sort());
    expect(scores(lexical)).toEqual(descending(scores(lexical)));
    expect(scores(lexical)).not.toEqual(scores(off));
  });

  it("explain splits each score into its parts", async () => {
    const g = await codeGraph();
    await g.insert.text("Ann pays with the charge card on Monday.", { source_id: "long" });
    const found = (await g.search("charge card", { explain: true })).hits;
    expect(new Set(found.map((h) => h.kind))).toEqual(new Set(["entity", "passage"]));
    for (const { parts, score } of found) {
      expect([parts!.embedding, parts!.rerank]).toEqual([null, null]);
      expect(parts!.words! + parts!.substring! + parts!.phrase!).toBeCloseTo(score, 6);
    }
    expect(found.some((h) => h.kind === "entity" && h.parts!.substring)).toBe(true);
    expect(found.some((h) => h.kind === "passage" && h.parts!.phrase)).toBe(true);
    const seeds = (await g.retrieve("charge card", { explain: true })).seeds;
    const entityParts = found.filter((h) => h.kind === "entity").map((h) => h.parts);
    expect(seeds.map((s) => s.parts)).toEqual(entityParts.slice(0, seeds.length));
    const ranked = (await g.search("charge card", { rerank: "lexical", explain: true })).hits;
    expect(ranked.every((h) => h.parts!.rerank === h.score)).toBe(true);
    expect("parts" in (await g.search("charge card")).hits[0]!).toBe(false);
    expect("parts" in (await g.retrieve("charge card")).seeds[0]!).toBe(false);
  });

  it("a full passage cache drops every eighth entry", () => {
    const cache = new Map<string, number>();
    for (let i = 0; i <= 40_000; i++) remember(cache, String(i), i);
    expect(cache.size).toBe(35_001);
    expect([0, 1, 7, 8, 9, 40_000].map((i) => cache.has(String(i)))).toEqual([false, true, true, false, true, true]);
  });

  it("search and retrieve tokenize each passage once", async () => {
    const g = open();
    const asked: unknown[] = [];
    const noIndex = async (_ns: string, words: readonly string[]): Promise<null> => {
      asked.push(words);
      return null;
    };
    Object.defineProperty(g.store, "passageIndex", { value: noIndex });
    const texts = ["Ann charges every card on Monday.", "Bob paints murals in Zurich on Fridays."];
    for (const [i, text] of texts.entries()) await g.insert.text(text, { source_id: `s${i}` });
    passageDocs.clear();
    const first = await g.search("charge card", { kinds: ["passage"] });
    const cached = new Map(passageDocs);
    const reads = vi.spyOn(passageDocs, "get");
    const writes = vi.spyOn(passageDocs, "set");
    expect(await g.search("charge card", { kinds: ["passage"] })).toEqual(first);
    expect(asked).toEqual([
      ["card", "charge"],
      ["card", "charge"],
    ]);
    expect((await g.retrieve("Ann charges card")).context).toContain("Ann charges every card");
    const [ann, bob] = texts.map((text) => ids.contentHash(new TextEncoder().encode(`\n${text}`)));
    const read = (key: string): number => reads.mock.calls.filter(([k]) => k === key).length;
    expect(read(ann)).toBeGreaterThan(read(bob));
    expect(writes).not.toHaveBeenCalled();
    expect(cached.size).toBe(texts.length);
    expect([...cached].every(([key, doc]) => passageDocs.get(key) === doc)).toBe(true);
    vi.restoreAllMocks();
  });

  it("search keeps only the passages and entities of the given sources", async () => {
    const g = open();
    await g.insert.text("Ann moved to Lisbon.", {
      source_id: "turn-1",
      facts: { entities: [{ type: "City", name: "Lisbon" }] },
    });
    await g.insert.text("Lisbon trams are yellow.", { source_id: "turn-2", facts: { entities: [] } });
    const ids = (result: SearchResult) => result.hits.map((h) => h.passage?.source_id ?? h.id).sort(comparePy);
    expect(ids(await g.search("Lisbon", { source_ids: ["turn-2"] }))).toEqual(["turn-2"]);
    expect(ids(await g.search("Lisbon", { source_ids: ["turn-1"] }))).toEqual(["city:lisbon", "turn-1"]);
    await expect(g.search("a", { source_ids: [] })).rejects.toThrow("source_ids must name at least one source id");
  });

  it("search validates its arguments", async () => {
    const g = open();
    const cases: Array<[string, object, string]> = [
      [" ", {}, "query cannot be empty"],
      ["a", { kinds: [] }, "kinds must name at least one kind"],
      ["a", { kinds: ["edge"] }, "kinds must be entity or passage, got 'edge'"],
      ["a", { types: [] }, "types must name at least one type"],
      ["a", { k: 0 }, "k must be >= 1, got 0"],
      ["a", { explain: 1 }, "explain must be a boolean, got number"],
    ];
    for (const [query, options, message] of cases) await expect(g.search(query, options)).rejects.toThrow(message);
  });
}

await forEachStore("search", suite);
