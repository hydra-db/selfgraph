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

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "cite");
  const graph = async (): Promise<SelfGraph> => {
    const g = open();
    await g.insert.facts(FACTS);
    await g.insert.text("Acme hired 40 engineers.", { source_id: "note" });
    return g;
  };

  it("numbers every record and lists the evidence", async () => {
    const g = await graph();
    const plain = await g.retrieve("Ann Acme engineers");
    expect("evidence" in plain).toBe(false);
    const result = await g.retrieve("Ann Acme engineers", { numbered: true });
    const lines = result.context.split("\n");
    expect(lines[0]).toBe("SOURCE #1 | Acme hired 40 engineers.");
    expect(result.evidence!.map((r) => r.n)).toEqual(lines.map((_, i) => i + 1));
    expect(lines.map((line) => line.split(" | ").slice(1).join(" | "))).toEqual(result.evidence!.map((r) => r.text));
    expect(result.evidence![0]!.kind).toBe("passage");
    expect(result.evidence![0]!.id).toMatch(/^sv:.*:chunk:/);
    expect(plain.context).toBe(lines.map((line, i) => line.replace(` #${i + 1} |`, " |")).join("\n"));
    const later = await g.retrieve("Acme engineers", { numbered: 7 });
    expect(later.evidence![0]!.n).toBe(7);
    expect(later.context.startsWith("SOURCE #7 | ")).toBe(true);
    expect((await g.retrieve("Ann", { numbered: true, budget_tokens: 1 })).evidence).toEqual([]);
    await expect(g.retrieve("Ann", { numbered: 0 })).rejects.toThrow("numbered must be >= 1, got 0");
    await expect(g.retrieve("Ann", { numbered: "1" as never })).rejects.toThrow(
      "numbered must be an integer, got string",
    );
  });

  it("reports unknown, uncited, and unsupported citations", async () => {
    const g = await graph();
    const result = await g.retrieve("Ann Acme engineers", { numbered: true });
    const ceo = result.evidence!.find((r) => r.text.includes("CEO_OF"))!.n;
    const answer = `Ann is CEO of Acme [${ceo}]. Acme hired 40 engineers.[1]\nIt is in Berlin [1, 9]! Bob runs it [1]. Yes.`;
    expect(await g.checkCitations(answer, result)).toEqual({
      ok: false,
      unknown: [9],
      uncited: ["Yes."],
      unsupported: [
        { sentence: "It is in Berlin [1, 9]!", cited: [1, 9], missing: ["Berlin"] },
        { sentence: "Bob runs it [1].", cited: [1], missing: ["Bob"] },
      ],
    });
    const good = `Ann leads Acme since 2019 [${ceo}].\n\nAcme has 40 engineers [1].`;
    expect(checkCitations(good, result).ok).toBe(true);
    expect(checkCitations(good, JSON.parse(JSON.stringify(result))).ok).toBe(true);
    expect(checkCitations(good, result.evidence).ok).toBe(true);
    expect(checkCitations(good, await g.retrieve("Ann")).unknown).toEqual([1, ceo]);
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
  const checked = async () => (await callTool("check_citations", { answer: `Ann leads Acme [${last}].` })).result;
  expect(await checked()).toMatchObject({ ok: true });
  await callTool("use_namespace", { namespace: uniqueNs("cite-other") });
  expect(await checked()).toMatchObject({ unknown: [last] });
});
