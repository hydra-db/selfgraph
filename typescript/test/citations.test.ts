import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { checkCitations, SelfGraph } from "../src/index.js";
import { SessionEvidence } from "../src/internal/sessionEvidence.js";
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

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "cite");
  it("finds and cites a word split by an invisible format character", async () => {
    for (const hidden of ["\u00ad", "\u2060"]) {
      const text = `The sur${hidden}charge on high in${hidden}comes is due.`;
      const g = open();
      await g.insert.text(text, { source_id: "doc", facts: { entities: [], relations: [] } });
      expect((await g.search("surcharge incomes")).hits).toHaveLength(1);
      const passage = [{ n: 1, kind: "passage", id: "p", text }];
      expect(checkCitations("The surcharge on high incomes is due [1].", passage).ok).toBe(true);
      const plain = [{ n: 1, kind: "passage", id: "p", text: text.replaceAll(hidden, "") }];
      expect(checkCitations(`${text.slice(0, -1)} [1].`, plain).ok).toBe(true);
    }
    const bought = "บริษัทแอคมี\u200bซื้อ\u200bบริษัทโกลเบ็กซ์";
    const thai = [{ n: 1, kind: "passage", id: "p", text: `${bought}\u200bในปี 2021` }];
    expect(checkCitations(`${bought} [1].`, thai).ok).toBe(true);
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
  expect(report.unsupported).toEqual([
    { sentence: "Globex did too [1].", cited: [1], missing: ["Globex"], closest: null },
  ]);
});

it("passes a refusal and reads ranges, footnotes, and lenticular brackets", () => {
  const evidence = [
    { n: 1, kind: "relation", id: "r1", text: "Ann -[WORKS_AT]-> Acme" },
    { n: 2, kind: "relation", id: "r2", text: "Bob -[WORKS_AT]-> Acme" },
    { n: 3, kind: "passage", id: "p3", text: "Bob lives in Berlin." },
  ];
  for (const [answer, uncited, unsupported] of [
    ["I don't know.", [], []],
    ["The graph does not say.", [], []],
    ["I cannot answer. Nothing is known. None of the sources say.", [], []],
    ["Ann never answered.", ["Ann never answered."], []],
    ["Ann does not work at Acme.", ["Ann does not work at Acme."], []],
    ["Ann and Bob work at Acme [1-2]. Ann works at Acme [^1]. Bob works at Acme 【2】。", [], []],
    ["It ran in [2021-2022].", ["It ran in [2021-2022]."], []],
    ["Bob lives in Paris [1, 3].", [], [[[1, 3], ["Paris"], 3]]],
    ["Ann lives in Rome [1–3].", [], [[[1, 2, 3], ["Rome"], 1]]],
    ["Carol is in Rome [1].", [], [[[1], ["Carol", "Rome"], null]]],
  ] as Array<[string, string[], Array<[number[], string[], number | null]>]>) {
    const report = checkCitations(answer, evidence);
    const got = report.unsupported.map((u) => [u.cited, u.missing, u.closest]);
    expect([report.ok, report.uncited, got], answer).toEqual([
      !uncited.length && !unsupported.length,
      uncited,
      unsupported,
    ]);
  }
  expect(checkCitations("Ann works at Acme [1-900].", evidence).unknown).toEqual([900]);
  expect(checkCitations(`Ann works at Acme [${2n ** 70n}].`, evidence).unknown).toEqual([2 ** 70]);
});

it("exits 1 when the report is not ok, and an empty answer is not ok", () => {
  const evidence = { evidence: [{ n: 1, text: "Ann Lee is the CEO of Acme." }] };
  expect(["", " \n ", "[1]"].map((text) => checkCitations(text, evidence).ok)).toEqual([false, false, false]);
  const path = join(dir, "lee.json");
  const answer = join(dir, "lee.txt");
  writeFileSync(path, JSON.stringify(evidence));
  for (const [text, code] of [
    ["Ann Lee is the CEO of Acme [1].", 0],
    ["Ann Lee is the CEO of Globex [1].", 1],
    ["", 1],
  ] as const) {
    writeFileSync(answer, text);
    const run = cli(["check-citations", answer, "--evidence", path]);
    expect([run.code, (run.out as { ok: boolean }).ok]).toEqual([code, code === 0]);
  }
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
    { sentence: `Ann leads Acme [${last}].`, cited: [last], missing: ["leads"], closest: last },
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

it("keeps no evidence from MCP retrieves overtaken by a namespace switch", async () => {
  const first = uniqueNs("cite");
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-cite-switch-"), namespace: first });
  type Evidence = { evidence: Array<{ n: number; text: string }> };
  await callTool("insert_facts", { facts: FACTS });
  const retrieve = SelfGraph.prototype.retrieve;
  let begin = () => {};
  let release = () => {};
  const started = new Promise<void>((resolve) => (begin = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  const spy = vi.spyOn(SelfGraph.prototype, "retrieve").mockImplementation(async function (this: SelfGraph, ...args) {
    begin();
    await released;
    return retrieve.apply(this, args);
  });
  try {
    const calls = ["Ann", "Acme"].map((query) => callTool("retrieve", { query, numbered: true }));
    await started;
    await callTool("use_namespace", { namespace: uniqueNs("cite-other") });
    await callTool("use_namespace", { namespace: first });
    release();
    for (const { result } of await Promise.all(calls)) expect((result as Evidence).evidence).not.toEqual([]);
  } finally {
    spy.mockRestore();
  }
  expect(await callTool("check_citations", { answer: "Ann is CEO of Acme [1]." })).toMatchObject({
    isError: true,
    result: { error: "no numbered retrieve in this session; call retrieve with numbered true first" },
  });
  const fresh = ((await callTool("retrieve", { query: "Ann", numbered: true })).result as Evidence).evidence;
  expect(fresh[0]!.n).toBe(1);
  const cited = fresh.find((r) => r.text.includes("CEO_OF"))!.n;
  expect(await callTool("check_citations", { answer: `Ann is CEO of Acme [${cited}].` })).toMatchObject({
    result: { ok: true },
  });
});

it("keeps one copy of a repeated MCP evidence record under every number", async () => {
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-cite-kept-"), namespace: uniqueNs("cite") });
  type Evidence = { evidence: Array<{ n: number; kind: string; id: string; text: string }> };
  const call = async (tool: string, args: Record<string, unknown>) => {
    const { result, isError } = await callTool(tool, args);
    expect(isError, JSON.stringify(result)).toBe(false);
    return result;
  };
  const note = "Acme hired 40 engineers.";
  await call("insert_facts", { facts: FACTS });
  await call("insert_text", { text: note, source_id: "note", metadata: { desk: "news" } });
  const issued: Evidence["evidence"] = [];
  const ask = async () => {
    const queries = ["Ann Acme", "Acme", "Ann"];
    const results = await Promise.all(queries.map((query) => call("retrieve", { query, numbered: true })));
    for (const result of results) issued.push(...(result as Evidence).evidence);
  };
  const hold = vi.spyOn(SessionEvidence.prototype, "hold");
  try {
    await ask();
    await ask();
    await call("update_entity", { id: "person:ann", properties: { role: "director" } });
    await call("forget_source", { source_id: "note", mode: "erase" });
    await call("insert_text", { text: note, source_id: "memo" });
    await ask();

    issued.sort((a, b) => a.n - b.n);
    expect(issued.map((r) => r.n)).toEqual(issued.map((_, i) => i + 1));
    const keys = issued.map(({ kind, id, text }) => ({ kind, id, text }));
    const distinct = new Set(keys.map((key) => JSON.stringify(key))).size;
    const [held, ...others] = new Set(hold.mock.contexts as SessionEvidence[]);
    expect(others).toEqual([]);
    expect(new Set(held!.records).size).toBe(distinct);
    expect(distinct).toBeLessThan(keys.length);
    expect(held!.records).toEqual(keys);
    expect(new Set(keys.filter((r) => r.kind === "passage" && r.text === note).map((r) => r.id)).size).toBe(2);

    const leads = issued.filter((r) => r.text.includes("CEO_OF")).map((r) => r.n);
    expect(leads.length).toBeGreaterThan(3);
    const answer = leads.map((n) => `Ann is CEO of Acme [${n}].`).join(" ");
    expect(await call("check_citations", { answer })).toMatchObject({ ok: true });
    const ann = issued.filter((r) => r.id === "person:ann").map((r) => r.n);
    const [old, now] = [ann[0]!, ann.at(-1)!];
    expect(
      await call("check_citations", { answer: `Ann is director [${old}]. Ann is director [${now}].` }),
    ).toMatchObject({ unsupported: [{ cited: [old], missing: ["director"] }] });
    const next = issued.length + 1;
    expect(await call("check_citations", { answer: `Ann [${next}].` })).toMatchObject({ unknown: [next] });

    await call("use_namespace", { namespace: uniqueNs("cite-other") });
    expect(held).toEqual(new SessionEvidence());
  } finally {
    hold.mockRestore();
  }
});

it("keeps abbreviations inside cited sentences while splitting real sentence ends", () => {
  const evidence = [
    {
      n: 1,
      kind: "passage",
      id: "p1",
      text: "Duke Energy Corp. and NextEra Energy, Inc. and Chevron Corp. operate U.S. utilities. No. 1",
    },
    { n: 2, kind: "passage", id: "p2", text: "European grid assets expanded." },
  ];
  for (const answer of [
    "Duke Energy Corp. operates utilities [1].",
    "Duke Energy Corp. operates No. 1 [1].",
    "NextEra Energy, Inc. and Chevron Corp. operate U.S. utilities [1].",
    "NextEra Energy, Inc. operates in the U.S. [1] European grid assets expanded [2].",
  ]) {
    expect(checkCitations(answer, evidence).ok).toBe(true);
  }
  const ev = [
    { n: 1, kind: "passage", id: "p1", text: "Ann acquired Globex." },
    { n: 2, kind: "passage", id: "p2", text: "She leads sales." },
  ];
  for (const [answer, first] of [
    ["Bob said no. Ann acquired Globex [1].", "Bob said no."],
    ["Acme Corp. She leads sales [2].", "Acme Corp."],
    ["Bob said no. she leads sales [2].", "Bob said no."],
  ] as const) {
    const report = checkCitations(answer, ev);
    expect([report.uncited, report.unsupported]).toEqual([[first], []]);
  }
  const split = checkCitations("U.S. utilities operate. European grid assets expanded [2].", evidence);
  expect([split.uncited, split.unsupported]).toEqual([["U.S. utilities operate."], []]);
  const splitQ = checkCitations("Did it operate in the U.S.? European grid assets expanded [2].", evidence);
  expect([splitQ.ok, splitQ.uncited, splitQ.unsupported]).toEqual([false, ["Did it operate in the U.S.?"], []]);
  const uncited = checkCitations("Duke Energy Corp. operates in the U.S.", evidence);
  expect([uncited.ok, uncited.uncited]).toEqual([false, ["Duke Energy Corp. operates in the U.S."]]);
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
