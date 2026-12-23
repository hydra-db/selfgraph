import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, expect, it, vi } from "vitest";

import {
  type Extraction,
  ids,
  type Reranker,
  type Schema,
  type SearchResult,
  type SelfGraph,
  type SelfGraphOptions,
} from "../src/index.js";
import { passageDocs } from "../src/retrieval.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir } from "./helpers.js";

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

  it("search and retrieve tokenize each passage once", async () => {
    const g = open();
    const texts = ["Ann charges every card on Monday.", "Bob paints murals in Zurich on Fridays."];
    for (const [i, text] of texts.entries()) await g.insert.text(text, { source_id: `s${i}` });
    passageDocs.clear();
    const first = await g.search("charge card", { kinds: ["passage"] });
    const cached = new Map(passageDocs);
    const reads = vi.spyOn(passageDocs, "get");
    const writes = vi.spyOn(passageDocs, "set");
    expect(await g.search("charge card", { kinds: ["passage"] })).toEqual(first);
    expect((await g.retrieve("Ann charges card")).context).toContain("Ann charges every card");
    const [ann, bob] = texts.map((text) => ids.contentHash(new TextEncoder().encode(`\n${text}`)));
    const read = (key: string): number => reads.mock.calls.filter(([k]) => k === key).length;
    expect(read(ann)).toBeGreaterThan(read(bob));
    expect(writes).not.toHaveBeenCalled();
    expect(cached.size).toBe(texts.length);
    expect([...cached].every(([key, doc]) => passageDocs.get(key) === doc)).toBe(true);
    vi.restoreAllMocks();
  });

  it("search validates its arguments", async () => {
    const g = open();
    const cases: Array<[string, object, string]> = [
      [" ", {}, "query cannot be empty"],
      ["a", { kinds: [] }, "kinds must name at least one kind"],
      ["a", { kinds: ["edge"] }, "kinds must be entity or passage, got 'edge'"],
      ["a", { types: [] }, "types must name at least one type"],
      ["a", { k: 0 }, "k must be >= 1, got 0"],
    ];
    for (const [query, options, message] of cases) await expect(g.search(query, options)).rejects.toThrow(message);
  });
}

await forEachStore("search", suite);
