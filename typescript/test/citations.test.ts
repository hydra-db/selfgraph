import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { checkCitations, type SelfGraph, ValidationError } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { DEFAULT_SETTINGS } from "../src/runtime.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir, tempKuzu, uniqueNs } from "./helpers.js";

const FACTS = {
  entities: [
    { type: "Person", name: "Ann" },
    { type: "Company", name: "Acme" },
  ],
  relations: [{ from_entity: "person:ann", type: "CEO_OF", to_entity: "company:acme", properties: { since: 2019 } }],
};

it("splits sentences after closing punctuation and keeps abbreviations in continuations", () => {
  const evidence = [{ n: 1, kind: "passage", id: "p1", text: "Ann acquired Globex Corp. next." }];
  for (const first of [
    'Bob said "No."',
    "Bob asked “Why?”",
    "Bob refused (for now!)",
    "Bob said 'No.'",
    "Bob said ‘No.’",
    "Bob said «No.»",
    "He runs (Acme Corp.)",
  ]) {
    const report = checkCitations(`${first} Ann acquired Globex [1].`, evidence);
    expect([report.uncited, report.unsupported]).toEqual([[first], []]);
  }

  const report = checkCitations("Ann (“Globex Corp.” next) acquired Globex [1].", evidence);
  expect(report.ok).toBe(true);
});

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "cite");
  const graph = async (): Promise<SelfGraph> => {
    const g = open();
    await g.insert.facts(FACTS);
    await g.insert.text("Acme hired 40 engineers.", { source_id: "note" });
    return g;
  };

  it("reports unknown, uncited, and unsupported citations", async () => {
    const g = await graph();
    const result = await g.retrieve("Ann Acme engineers", { numbered: true });
    const ceo = result.evidence!.find((r) => r.text.includes("CEO_OF"))!.n;
    const answer = `Ann is CEO of Acme [${ceo}]. Acme hired 40 engineers.[1]\nIt is in Berlin [1, 9]! Bob runs it [1]. Yes.\nCarol owns Globex [99].`;
    expect(await g.checkCitations(answer, result)).toEqual({
      ok: false,
      unknown: [9, 99],
      uncited: ["Yes."],
      unsupported: [
        { sentence: "It is in Berlin [1, 9]!", cited: [1, 9], missing: ["Berlin"] },
        { sentence: "Bob runs it [1].", cited: [1], missing: ["Bob", "runs"] },
      ],
    });
    const good = `Ann is CEO of Acme since 2019 [${ceo}].\n\nAcme has 40 engineers [1].`;
    expect(checkCitations(good, result).ok).toBe(true);
    expect(checkCitations(good, JSON.parse(JSON.stringify(result))).ok).toBe(true);
    expect(checkCitations(good, result.evidence).ok).toBe(true);
    const plain = await g.retrieve("Ann");
    for (const unnumbered of [plain, { foo: 1 }, { evidence: null }, []]) {
      const check = () => checkCitations(good, unnumbered);
      expect(check).toThrow(
        expect.objectContaining({
          message: "evidence holds no numbered records; check against the result of a numbered retrieve",
          field: "evidence",
        }),
      );
    }
    const bad = () => checkCitations(good, [{ n: "1", text: "x" }]);
    expect(bad).toThrow(ValidationError);
    expect(bad).toThrow("evidence must be a retrieve result");
    expect(() => checkCitations(null as never, [])).toThrow("answer must be a string, got null");
  });
}

await forEachStore("citations", suite);

const dir = tempDir("sg-cite-cli-");
const cli = (args: string[]) =>
  runCli(["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), ...args], {
    env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined },
  });

beforeAll(buildCli);
afterAll(close);

it("prints numbered evidence and checks an answer file against it", () => {
  const facts = join(dir, "facts.json");
  writeFileSync(facts, JSON.stringify(FACTS));
  expect(cli(["insert", "facts", facts]).code).toBe(0);
  expect(cli(["insert", "text", "Acme hired 40 engineers.", "--source-id", "note"]).code).toBe(0);
  const evidence = join(dir, "evidence.json");
  writeFileSync(evidence, JSON.stringify(cli(["retrieve", "Ann", "Acme", "--numbered"]).out));
  const answer = join(dir, "answer.txt");
  writeFileSync(answer, "Acme hired 40 engineers [1]. Globex did too [1].");
  const report = cli(["check-citations", answer, "--evidence", evidence]).out as { unsupported: unknown };
  expect(report.unsupported).toEqual([{ sentence: "Globex did too [1].", cited: [1], missing: ["Globex"] }]);
});

it("continues MCP numbering across retrieves and resets it on a namespace switch", async () => {
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-cite-mcp-"), namespace: uniqueNs("cite") });
  type Evidence = { evidence: Array<{ n: number; text: string }> };
  await callTool("insert_facts", { facts: FACTS });
  const first = ((await callTool("retrieve", { query: "Ann", numbered: true })).result as Evidence).evidence;
  const second = ((await callTool("retrieve", { query: "Acme", numbered: true })).result as Evidence).evidence;
  expect("evidence" in ((await callTool("retrieve", { query: "Acme" })).result as object)).toBe(false);
  expect([...first, ...second].map((r) => r.n)).toEqual([...first, ...second].map((_, i) => i + 1));
  const last = second.find((r) => r.text.includes("CEO_OF"))!.n;
  const checked = () => callTool("check_citations", { answer: `Ann is CEO of Acme [${last}].` });
  const leads = await callTool("check_citations", {
    answer: `Ann is CEO of Acme [${last}]. Ann leads Acme [${last}].`,
  });
  expect((leads.result as { unsupported: unknown }).unsupported).toEqual([
    { sentence: `Ann leads Acme [${last}].`, cited: [last], missing: ["leads"] },
  ]);
  expect(await checked()).toMatchObject({ result: { ok: true } });
  await callTool("use_namespace", { namespace: uniqueNs("cite-other") });
  const failed = await checked();
  expect(failed).toMatchObject({
    isError: true,
    result: {
      code: "invalid_argument",
      error: "no numbered retrieve in this session; call retrieve with numbered true first",
    },
  });
  expect("field" in (failed.result as object)).toBe(false);
});

it("never gives concurrent MCP retrieves in one session the same number", async () => {
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-cite-race-"), namespace: uniqueNs("cite") });
  type Evidence = { evidence: Array<{ n: number; text: string }> };
  await callTool("insert_facts", { facts: FACTS });
  const [first, second] = (
    await Promise.all(["Ann", "Acme"].map((query) => callTool("retrieve", { query, numbered: true })))
  ).map((r) => (r.result as Evidence).evidence);
  const numbers = [...first!, ...second!].map((r) => r.n).sort((a, b) => a - b);
  expect(numbers).toEqual(numbers.map((_, i) => i + 1));
  const [a, b] = [first!, second!].map((held) => held.find((r) => r.text.includes("CEO_OF"))!.n);
  const checked = await callTool("check_citations", { answer: `Ann is CEO of Acme [${a}]. Ann runs Acme [${b}].` });
  const report = checked.result as { unknown: number[]; unsupported: Array<{ missing: string[] }> };
  expect([report.unknown, report.unsupported.map((u) => u.missing)]).toEqual([[], [["runs"]]]);
});

it("checks lowercase words, and one entity record per claim", () => {
  const evidence = [
    { n: 1, kind: "entity", id: "person:priya-raman", text: "Priya Raman (Person)" },
    { n: 2, kind: "entity", id: "team:platform-team", text: "Platform Team (Team)" },
    { n: 3, kind: "relation", id: "r1", text: "Priya Raman WORKS_AT Acme. Acme stores orders in Postgres." },
  ];
  const answers: Record<string, string[]> = {
    "Priya Raman leads the Platform Team [1, 2].": ["leads", "Platform", "Team"],
    "Priya Raman is in the Platform Team [1, 2].": ["Platform", "Team"],
    "Priya Raman owns a robot named zed [1].": ["owns", "robot", "named", "zed"],
    "Acme stores orders in mysql [3].": ["mysql"],
    "Acme stores orders in MySQL [3].": ["MySQL"],
  };
  for (const [answer, missing] of Object.entries(answers)) {
    const report = checkCitations(answer, evidence);
    expect([report.ok, report.unsupported.map((u) => u.missing)]).toEqual([false, [missing]]);
  }
  for (const answer of [
    "Priya Raman works at Acme [3].",
    "Priya Raman is a person [1].",
    "Acme stores orders [1, 3].",
  ]) {
    expect(checkCitations(answer, evidence).ok).toBe(true);
  }
});

it("checkCitations skips function words but not acronyms and names", () => {
  for (const [answer, text, missing] of [
    ["Le plafond est fixé à 32 600 € par enfant pour les familles [1].", "Plafond fixé 32 600 € enfant.", ["familles"]],
    ["Für einen Antrag mit einem Formular [1].", "Antrag Formular", []],
    ["Les familles ont un plafond [1].", "Familles plafond", []],
    ["À Paris, une famille per ora [1].", "Paris famille ora", []],
    ["The UN sanctioned Iran [1].", "The EU sanctioned Iran.", ["UN"]],
    ["UN sanctioned Iran [1].", "The EU sanctioned Iran.", ["UN"]],
    ["Ed met Al about Y, OS and NAS [1].", "Met.", ["Ed", "Al", "Y", "OS", "NAS"]],
  ] as const) {
    const report = checkCitations(answer, [{ n: 1, kind: "passage", id: "p1", text }]);
    expect(report.unsupported.flatMap((u) => u.missing)).toEqual(missing);
  }
});
