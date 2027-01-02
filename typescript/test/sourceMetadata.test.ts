import { beforeAll, expect, it } from "vitest";

import { type JsonObject, KuzuStore, type RetrievalResult, type SearchResult, type SelfGraph } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { DEFAULT_SETTINGS } from "../src/runtime.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempKuzu } from "./helpers.js";

beforeAll(buildCli);

const PEOPLE = [
  { type: "Person", name: "Ann" },
  { type: "City", name: "Lisbon" },
  { type: "Drink", name: "Tea" },
];
const MOVED = { from_entity: "person:ann", type: "LIVES_IN", to_entity: "city:lisbon" };
const LIKES = { subject_entity: "person:ann", key: "drink", value_entity: "drink:tea" };
const ANN = { entities: [{ type: "Person", name: "Ann" }] };

async function company(g: SelfGraph): Promise<SelfGraph> {
  await g.insert.facts({ entities: PEOPLE });
  const hr = { source_id: "hr", metadata: { team: "hr", year: 2026 }, facts: { relations: [MOVED] } };
  await g.insert.text("Ann moved to Lisbon.", hr);
  const bar = { source_id: "bar", metadata: { team: "bar", tags: ["food", "fun"] }, facts: { preferences: [LIKES] } };
  await g.insert.text("Ann drinks tea.", bar);
  const blog = { source_id: "blog", facts: { relations: [MOVED] } };
  await g.insert.text("Ann lives in Lisbon and drinks tea.", blog);
  return g;
}

const quoted = (found: RetrievalResult) =>
  found.context_records
    .filter((r) => r.kind === "passage")
    .map((r) => r.source_id)
    .sort();
const shown = (found: SearchResult) => found.hits.map((h) => h.passage?.text ?? h.id).sort();

function suite(store: StoreSpec) {
  const open = freshGraphs(store, "labels");

  it("retrieve keeps what sources with the metadata support", async () => {
    const g = await company(open());
    for (const [query, start] of [
      ["Ann Lisbon tea", {}],
      [null, { entity_ids: ["person:ann"] }],
    ] as const) {
      const hr = await g.retrieve(query, { ...start, source_metadata: { team: "hr" } });
      expect(quoted(hr)).toEqual(["hr"]);
      expect(hr.subgraph.relations.map((r) => r.type)).toEqual(["LIVES_IN"]);
      expect(hr.subgraph.preferences).toEqual([]);
      const bar = await g.retrieve(query, { ...start, source_metadata: { team: "bar" } });
      expect(quoted(bar)).toEqual(["bar"]);
      expect(bar.subgraph.relations).toEqual([]);
      expect(bar.subgraph.preferences.map((p) => p.key)).toEqual(["drink"]);
      expect(quoted(await g.retrieve(query, { ...start, source_metadata: { team: "legal" } }))).toEqual([]);
    }
  });

  it("source_metadata matches any listed value and every key", async () => {
    const g = await company(open());
    const found = async (source_metadata: JsonObject, source_ids: string[] | null = null) => {
      const { hits } = await g.search("Ann", { kinds: ["passage"], source_metadata, source_ids });
      return hits.map((h) => h.passage!.source_id).sort();
    };
    expect(await found({ team: ["hr", "bar"] })).toEqual(["bar", "hr"]);
    expect(await found({ team: ["hr", "bar"], year: 2026 })).toEqual(["hr"]);
    expect(await found({ year: "2026" })).toEqual([]);
    expect(await found({ team: null })).toEqual([]);
    expect(await found({ tags: "fun" })).toEqual(["bar"]);
    expect(await found({ tags: ["sad", "food"] })).toEqual(["bar"]);
    expect(await found({ team: ["hr", "bar"] }, ["bar", "blog"])).toEqual(["bar"]);
    await g.insert.text("Ann signed.", { source_id: "flag", metadata: { ok: true }, facts: { entities: [] } });
    expect(await found({ ok: true })).toEqual(["flag"]);
    expect(await found({ ok: 1 })).toEqual([]);
  });

  it("source_metadata is read from each version of a source", async () => {
    const g = open();
    for (const [name, team] of [
      ["Ann", "hr"],
      ["Bob", "ops"],
    ] as const) {
      const facts = { entities: [{ type: "Person", name }] };
      await g.insert.text(`${name} joined.`, { source_id: "chat", metadata: { team }, facts });
    }
    for (const source_ids of [null, ["chat"]]) {
      const found = await g.search("Ann Bob joined", { source_ids, source_metadata: { team: "ops" } });
      expect(shown(found)).toEqual(["Bob joined.", "person:bob"]);
    }
  });

  it("source_metadata reads the version in force at as_of", async () => {
    const g = open();
    await g.insert.text("Ann is public.", { source_id: "doc", metadata: { level: "open" }, facts: ANN });
    await new Promise((r) => setTimeout(r, 10));
    const before = new Date();
    await new Promise((r) => setTimeout(r, 10));
    const closed = { source_id: "doc", metadata: { level: "closed" }, facts: ANN, replace_source: true };
    await g.insert.text("Ann is private.", closed);
    expect((await g.search("Ann", { source_metadata: { level: "open" } })).hits).toEqual([]);
    const past = await g.search("Ann", { source_metadata: { level: "open" }, as_of: before });
    expect(shown(past)).toEqual(["Ann is public.", "person:ann"]);
  });

  it("source_metadata rejects a filter that names nothing", async () => {
    const g = open();
    const cases: Array<[unknown, string]> = [
      [{}, "source_metadata must name at least one key"],
      [{ team: [] }, "source_metadata['team'] must name at least one value"],
      [["team"], "source_metadata must be a mapping, got array"],
      [{ " ": 1 }, "source_metadata keys cannot be empty or whitespace"],
    ];
    for (const [given, message] of cases) {
      const options = { source_metadata: given as JsonObject };
      await expect(g.search("Ann", options)).rejects.toThrow(message);
      await expect(g.retrieve("Ann", options)).rejects.toThrow(message);
    }
  });
}

it("source_metadata works from the CLI and MCP", async () => {
  const path = tempKuzu("sg-labels-");
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: path });
  try {
    for (const team of ["hr", "bar"]) {
      const note = { text: `Ann is in ${team}.`, source_id: team, metadata: { team }, facts: { entities: [] } };
      expect((await callTool("insert_text", note)).isError).toBe(false);
    }
    const asked = { query: "Ann", source_metadata: { team: "hr" } };
    expect(shown((await callTool("search", asked)).result as SearchResult)).toEqual(["Ann is in hr."]);
    expect(((await callTool("retrieve", asked)).result as RetrievalResult).context).not.toContain("Ann is in bar.");
  } finally {
    await close();
    await KuzuStore.closeDatabase(path);
  }
  const env = { env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined } };
  const ask = (command: string, ...flags: string[]) =>
    runCli(["--store", "kuzu", "--uri", path, command, "Ann", ...flags], env).out;
  expect(shown(ask("search", "--source-metadata", "team=hr") as SearchResult)).toEqual(["Ann is in hr."]);
  const either = ask("retrieve", "--source-metadata", '{"team": ["bar", "ops"]}') as RetrievalResult;
  expect(quoted(either)).toEqual(["bar"]);
});

await forEachStore("source metadata", suite);
