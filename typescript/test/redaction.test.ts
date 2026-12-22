import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { buildGraph } from "../src/client.js";
import { type FactsInput, type SelfGraph, ValidationError } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { PATTERNS, redactor } from "../src/redact.js";
import { checkSettings, DEFAULT_SETTINGS, type GraphSettings } from "../src/runtime.js";
import { forEachStore, freshGraphs, type StoreSpec, tempDir, tempKuzu, uniqueNs } from "./helpers.js";

type Case = { name: string; text: string; redacted: string; secrets: number; private: number; extra?: string[] };
const SHARED = JSON.parse(
  readFileSync(new URL("../../tests/fixtures/redaction_cases.json", import.meta.url), "utf8"),
) as { patterns: string[][]; cases: Case[] };
const KEY = "sk-proj-FAKEfakeFAKEfake0000notreal";
const NOTE = `Deploy notes.\nAnn set OPENAI_API_KEY=${KEY} for the staging job.\n<private>Ann lives at 12 Elm Street.</private>\nAnn works at Acme.`;
const QUOTE = `Ann uses token=${KEY} at Acme`;
const ENTITIES: FactsInput = {
  entities: [
    { type: "Person", name: "Ann" },
    { type: "Company", name: "Acme" },
  ],
};
const FACTS: FactsInput = {
  ...ENTITIES,
  relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme", evidence: [{ quote: QUOTE }] }],
};

/** Tell whether a value holds the fake key or the private address. @param value (unknown): the value. @return (boolean): whether it leaks. */
function leaks(value: unknown): boolean {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.includes("FAKEfake") || text.includes("Elm Street");
}

/** Export a graph's stored rows without the snapshot header and end row. @param g (SelfGraph): the graph. @return (Promise<unknown[]>): the rows. */
async function stored(g: SelfGraph): Promise<unknown[]> {
  return (await g.exportSnapshot()).slice(1, -1);
}

/** Run the CLI in process and capture what it prints. @param argv (string[]): the arguments. @return (Promise<[number, string]>): the exit code and stdout. */
async function cli(argv: string[]): Promise<[number, string]> {
  const out: string[] = [];
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown, ...rest: unknown[]) => {
    out.push(String(chunk));
    (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
    return true;
  });
  try {
    return [await main(argv), out.join("")];
  } finally {
    write.mockRestore();
  }
}

it("masks the shared cases the Python SDK masks, with the same pattern list", () => {
  expect(PATTERNS.map((p) => [...p])).toEqual(SHARED.patterns);
  for (const c of SHARED.cases) {
    const rules = redactor(c.extra ?? true)!;
    expect([c.name, ...rules.mask(c.text)]).toEqual([c.name, c.redacted, c.secrets, c.private]);
    expect(rules.mask(c.redacted)).toEqual([c.redacted, 0, 0]);
  }
});

it("reads the redact setting as words and JSON lists", () => {
  const settings = (redact: GraphSettings["redact"]) => ({
    ...DEFAULT_SETTINGS,
    store: "kuzu",
    uri: ":memory:",
    redact,
  });
  expect(checkSettings(settings(null)).redact).toBe(true);
  expect(checkSettings(settings(" ")).redact).toBe(true);
  expect(checkSettings(settings("off")).redact).toBe(false);
  expect(checkSettings(settings('["x[0-9]+"]')).redact).toEqual(["x[0-9]+"]);
  for (const [bad, message] of [
    ["maybe", "redact must be true, false, or a JSON list of regular expressions, got 'maybe'"],
    ['["("]', "redact pattern '(' is not a valid regular expression"],
  ] as const) {
    const error = (() => {
      try {
        checkSettings(settings(bad));
      } catch (exc) {
        return exc as ValidationError;
      }
      return null;
    })();
    expect([error?.message, error?.code, error?.field]).toEqual([message, "invalid_setting", "redact"]);
  }
});

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "redact");

  it("insert.text masks the text and the quotes of given facts, and insert.facts masks quotes", async () => {
    const g = open();
    const text = `${NOTE}\n${QUOTE}.`;
    const result = await g.insert.text(text, { source_id: "note", facts: FACTS });
    expect(result.warnings.filter((w) => w.code === "redacted").map((w) => w.message)).toEqual([
      "masked 3 secrets and 1 private block before the text was stored or sent to the LLM",
    ]);
    const [ev] = (await g.relations.evidence(result.relations[0]!.id)).items;
    expect(ev?.quote).toBe("Ann uses token=[redacted] at Acme");
    const masked = Array.from(redactor(true)!.mask(text)[0]);
    expect(masked.slice(ev!.start_offset!, ev!.end_offset!).join("")).toBe(ev?.quote);
    const facts = await g.insert.facts(FACTS, { source_id: "doc" });
    expect(facts.warnings.map((w) => w.code)).toEqual(["redacted"]);
    expect(leaks(await stored(g))).toBe(false);
  });

  it.each([
    ["yes", "redact must be true, false, or a list of regular expressions, got string"],
    [[1], "redact must be true, false, or a list of regular expressions, got array"],
    [["("], "redact pattern '(' is not a valid regular expression"],
  ])("rejects redact %j before any write", async (value, message) => {
    expect(() => open({ redact: value as never })).toThrow(message);
    const g = open();
    const calls = [
      () => g.insert.text(NOTE, { source_id: "n", redact: value as never }),
      () => g.insert.sync({ n: NOTE }, { redact: value as never }),
      () => g.insert.facts(FACTS, { redact: value as never }),
    ];
    for (const call of calls) {
      const error = await call().catch((exc: unknown) => exc);
      expect(error).toBeInstanceOf(ValidationError);
      expect([(error as ValidationError).message, (error as ValidationError).field]).toEqual([message, "redact"]);
    }
    expect(await stored(g)).toEqual([]);
  });
}

await forEachStore("redaction", suite);

it("the CLI masks sync and inserts by default and takes --redact", async () => {
  const flags = ["--store", "kuzu", "--uri", tempKuzu("sg-redact-cli-"), "--namespace", "redact"];
  const folder = join(tempDir("sg-redact-notes-"), "notes");
  mkdirSync(folder);
  writeFileSync(join(folder, "deploy.md"), NOTE);
  const facts = join(tempDir("sg-redact-facts-"), "facts.json");
  writeFileSync(facts, JSON.stringify(FACTS));
  const [code, out] = await cli([...flags, "sync", folder]);
  expect(code).toBe(0);
  expect(out).toContain("redacted");
  expect(leaks(out)).toBe(false);
  expect((await cli([...flags, "insert", "facts", facts, "--source-id", "doc"]))[0]).toBe(0);
  expect(leaks((await cli([...flags, "export", "snapshot"]))[1])).toBe(false);
  expect((await cli([...flags, "--redact", "false", "insert", "text", NOTE, "--source-id", "raw"]))[0]).toBe(0);
  expect(leaks((await cli([...flags, "export", "snapshot"]))[1])).toBe(true);
});

it.each([
  [null, false],
  ["false", true],
])("the MCP tools mask with the server setting %s", async (redact, leaked) => {
  const settings = {
    ...DEFAULT_SETTINGS,
    store: "kuzu",
    uri: tempKuzu("sg-redact-mcp-"),
    namespace: uniqueNs("redact"),
  };
  const root = realpathSync(tempDir("sg-redact-mcp-root-"));
  mkdirSync(join(root, "notes"));
  writeFileSync(join(root, "notes", "deploy.md"), NOTE);
  await configure({ ...settings, redact });
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  try {
    const results = [
      await callTool("insert_text", { text: NOTE, source_id: "note", full_result: true }),
      await callTool("insert_facts", { facts: FACTS, source_id: "doc", full_result: true }),
      await callTool("sync_folder", { directory: "notes" }),
    ];
    for (const { result, isError } of results) {
      expect(isError).toBe(false);
      const codes = (result as { warnings: Array<{ code: string }> }).warnings.map((w) => w.code);
      expect(codes.includes("redacted")).toBe(!leaked);
    }
    const created = await callTool("create_relation", {
      from_entity: "person:ann",
      type: "KNOWS",
      to_entity: "company:acme",
      evidence: [{ source_id: "s", quote: QUOTE }],
    });
    const id = (created.result as { id: string }).id;
    await callTool("update_relation", { id, evidence: [{ source_id: "s", quote: `Bearer ${KEY}` }] });
  } finally {
    cwd.mockRestore();
    await close();
  }
  const g = buildGraph(settings);
  try {
    expect(leaks(await stored(g))).toBe(leaked);
  } finally {
    await g.close();
  }
});
