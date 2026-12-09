import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { type FactsInput, type SelfGraph, ValidationError } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { DEFAULT_SETTINGS } from "../src/runtime.js";
import { forEachStore, freshGraphs, tempDir, tempKuzu } from "./helpers.js";

const TEXT = "Ann Lee leads the Payments team at Acme. In March, Bob Diaz joined Payments.";
const QUOTE = "Ann Lee leads the Payments team";
const FACTS: FactsInput = {
  entities: [
    { type: "Person", name: "Ann Lee" },
    { type: "Team", name: "Payments" },
  ],
  relations: [
    { from_entity: "person:ann-lee", type: "LEADS", to_entity: "team:payments", evidence: [{ quote: QUOTE }] },
  ],
};

/** List a relation's evidence as tuples. @param g (SelfGraph): the graph. @param id (string): the relation id. @return (Promise<Array<Array<string | null>>>): source id, version, and quote per record. */
async function evidenceOf(g: SelfGraph, id: string): Promise<Array<Array<string | null>>> {
  return (await g.relations.evidence(id)).items.map((ev) => [ev.source_id, ev.source_version, ev.quote ?? null]);
}

await forEachStore("insert.text with facts", (spec) => {
  const open = freshGraphs(spec, "withfacts");

  it("stores the source without extracting", async () => {
    const g = open();
    const result = await g.insert.text(TEXT, { source_id: "doc1", facts: FACTS });
    expect(result.entities.map((entity) => entity.type).sort()).toEqual(["Person", "Team"]);
    expect(result.relations.map((relation) => relation.type)).toEqual(["LEADS"]);
    expect(Object.keys(result.tiers)).not.toContain("extraction");
    expect(await evidenceOf(g, result.relations[0]!.id)).toEqual([["doc1", result.source_version, QUOTE]]);
    const retrieved = await g.retrieve("who leads payments", { numbered: true });
    expect(retrieved.context.split("\n")[0]).toBe(`SOURCE #1 | ${TEXT}`);
    expect(retrieved.evidence![0]!.kind).toBe("passage");
  });

  it("gives evidence the call's source_id unless it names one", async () => {
    const g = open();
    const evidence = [
      { quote: QUOTE, source_id: undefined },
      { source_id: "other", quote: QUOTE },
    ];
    const facts = { ...FACTS, relations: [{ ...FACTS.relations![0]!, evidence }] } as FactsInput;
    const result = await g.insert.facts(facts, { source_id: "doc2" });
    expect((await evidenceOf(g, result.relations[0]!.id)).sort()).toEqual([
      ["doc2", result.source_version, QUOTE],
      ["other", "other:manual", QUOTE],
    ]);
  });

  it("retires what only older versions stated on replace_source", async () => {
    const g = open();
    const first = await g.insert.text(TEXT, { source_id: "doc1", facts: FACTS });
    const joined = {
      entities: [
        { type: "Person", name: "Bob Diaz" },
        { type: "Team", name: "Payments" },
      ],
      relations: [{ from_entity: "person:bob-diaz", type: "JOINED", to_entity: "team:payments" }],
    } as FactsInput;
    const second = await g.insert.text("Bob Diaz joined Payments.", {
      source_id: "doc1",
      replace_source: true,
      facts: joined,
    });
    expect(second.source_diff!.retired).toEqual([first.relations[0]!.id]);
    expect(second.relations.map((relation) => relation.type)).toEqual(["JOINED"]);
  });

  it("rejects caller facts outside the schema in strict mode", async () => {
    const g = open({ schema: { entities: [{ name: "Person" }] }, schema_mode: "strict" });
    const error = await g.insert.text(TEXT, { source_id: "doc1", facts: FACTS }).catch((exc: unknown) => exc);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).code).toBe("schema_violation");
    expect((await g.entities.list()).items).toEqual([]);
  });

  it.each([{ instructions: { entities: "people" } }, { prompts: {} }])("rejects facts with %o", async (extra) => {
    const g = open();
    const error = await g.insert.text(TEXT, { source_id: "doc1", facts: FACTS, ...extra }).catch((exc: unknown) => exc);
    expect(error).toBeInstanceOf(ValidationError);
    expect([(error as ValidationError).code, (error as ValidationError).field]).toEqual(["invalid_argument", "facts"]);
    expect((error as ValidationError).message).toBe(
      "instructions and prompts guide extraction, which facts skip; pass one or the other",
    );
    expect((await g.entities.list()).items).toEqual([]);
  });
});

it("takes facts with the text through the CLI and MCP", async () => {
  const uri = tempKuzu("sg-withfacts-cli-");
  const path = join(tempDir("sg-withfacts-"), "facts.json");
  writeFileSync(path, JSON.stringify(FACTS));
  const flags = ["--store", "kuzu", "--uri", uri, "--namespace", "withfacts"];
  const out: string[] = [];
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown, ...rest: unknown[]) => {
    out.push(String(chunk));
    (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
    return true;
  });
  try {
    expect(await main([...flags, "insert", "text", TEXT, "--source-id", "doc1", "--facts", path])).toBe(0);
    const inserted = JSON.parse(out.join("")) as { entities: Array<{ type: string }> };
    expect(inserted.entities.map((entity) => entity.type).sort()).toEqual(["Person", "Team"]);
  } finally {
    write.mockRestore();
  }
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: "withfacts-mcp" });
  try {
    const { result, isError } = await callTool("insert_text", { text: TEXT, source_id: "doc1", facts: FACTS });
    expect(isError).toBe(false);
    const [relationId] = (result as { relations: string[] }).relations;
    expect(((await callTool("get_relation", { id: relationId })).result as { type: string }).type).toBe("LEADS");
  } finally {
    await close();
  }
});
