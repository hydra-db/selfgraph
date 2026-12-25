import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SelfGraph, SQLiteStore } from "../src/index.js";
import { passageDocs } from "../src/retrieval.js";
import { runCli } from "./helpers.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");
const QUERIES = [
  "invoice retry policy",
  "Who owns the invoice retry?",
  "parseInvoiceLine error handling",
  "Zürich office",
  "日本語 の 検索",
  "nothing here matches zzz",
  "the of and",
];

describe.skipIf(!sqlite)("the SQLite passage index", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "passage-index-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const open = (name: string): [SelfGraph, SQLiteStore] => {
    const store = new SQLiteStore(join(dir, name));
    return [new SelfGraph(store, { namespace: "words" }), store];
  };
  const answers = async (g: SelfGraph): Promise<unknown[]> => {
    const found: unknown[] = [];
    for (const query of QUERIES) {
      found.push((await g.search(query, { kinds: ["passage"], k: 50 })).hits, (await g.retrieve(query)).context);
    }
    return found;
  };
  const sameAsScan = async (g: SelfGraph, store: SQLiteStore): Promise<void> => {
    const indexed = await answers(g);
    expect(await store.passageIndex("words", ["invoice"])).not.toBeNull();
    Object.defineProperty(store, "passageIndex", { value: undefined, configurable: true });
    const scanned = await answers(g);
    Reflect.deleteProperty(store, "passageIndex");
    expect(indexed).toEqual(scanned);
  };
  const load = async (g: SelfGraph): Promise<void> => {
    const vocabulary =
      "invoice retry policy owner Mara Acme Zürich office parseInvoiceLine retryPolicy error 日本語 検索".split(" ");
    for (let i = 0; i < 30; i++) {
      const line = (at: number): string =>
        Array.from({ length: 9 }, (_, j) => vocabulary[(i * 7 + at * 5 + j * (1 + (i % 4))) % vocabulary.length]).join(
          " ",
        );
      const text = `# Part ${i % 4}\n\n${[0, 1, 2, 3].map((at) => `${line(at)}.`).join("\n")}`;
      await g.insert.text(text, { source_id: `s${i}`, chunking: "markdown" });
    }
    for (let i = 0; i < 3; i++) await g.insert.text("The invoice retry policy is shared.", { source_id: `same${i}` });
  };

  it("ranks like a scan through edits and erasure", async () => {
    const [g, store] = open("edits.sqlite");
    await load(g);
    await sameAsScan(g, store);
    await g.insert.text("Mara owns the invoice retry now.", { source_id: "s1", replace_source: true });
    await g.sources.retire("s2");
    await g.sources.erase("s3");
    await g.insert.text("A new invoice error.", { source_id: "late" });
    await sameAsScan(g, store);
    await g.close();
  });

  it("takes the words of an erased source out of the file", async () => {
    const [g, store] = open("erased.sqlite");
    await g.insert.text("the passphrase is xylophonequartz", { source_id: "secret" });
    await g.insert.text("the invoice retry policy", { source_id: "kept" });
    expect((await store.passageIndex("words", ["xylophonequartz"]))![1].size).toBe(1);
    await g.sources.erase("secret");
    expect((await store.passageIndex("words", ["xylophonequartz"]))![1].size).toBe(0);
    await g.close();
    const files = readdirSync(dir).filter((f) => f.startsWith("erased.sqlite"));
    const bytes = Buffer.concat(files.map((f) => readFileSync(join(dir, f))));
    expect(bytes.includes("xylophonequartz")).toBe(false);
    expect(bytes.includes("invoice")).toBe(true);
  });

  const indexed = (name: string): unknown[] => {
    const db = new sqlite!.DatabaseSync(join(dir, name));
    const rows = db
      .prepare("SELECT no, id, (SELECT count(*) FROM passage_chunks_v1_dirty) AS n FROM passage_chunks_v1")
      .all();
    db.close();
    return rows;
  };

  it("serves a new process without counting any passage again", async () => {
    const [g] = open("process.sqlite");
    await load(g);
    const { hits } = await g.search("invoice retry", { kinds: ["passage"], k: 50 });
    await g.close();
    const before = indexed("process.sqlite");
    const flags = ["--store", "sqlite", "--uri", join(dir, "process.sqlite"), "--namespace", "words"];
    const found = runCli([...flags, "search", "invoice retry", "--kind", "passage", "--k", "50"]);
    expect(found.code, found.err).toBe(0);
    expect((found.out as { hits: unknown }).hits).toEqual(JSON.parse(JSON.stringify(hits)));
    expect(hits.length).toBeGreaterThan(0);
    expect(indexed("process.sqlite")).toEqual(before);
  });

  it("counts only the passages of an entity's sources in retrieve by id", async () => {
    const [g] = open("by-id.sqlite");
    await load(g);
    await g.insert.facts({ entities: [{ type: "Person", name: "Nobody Known" }] });
    await g.insert.text("Ilse Brandt reads books.", { source_id: "ilse" });
    passageDocs.clear();
    await g.retrieve(null, { entity_ids: ["person:nobody-known"] });
    expect(passageDocs.size).toBe(0);
    const { context } = await g.retrieve(null, { entity_ids: ["thing:ilse-brandt"], depth: 0 });
    expect(context).toContain("reads books");
    expect(passageDocs.size).toBe(1);
    expect(indexed("by-id.sqlite")).toEqual([]);
    await g.close();
  });

  it("stops finding a passage whose link is deleted", async () => {
    const [g, store] = open("unlinked.sqlite");
    const { source_version: from_id } = await g.insert.text("the invoice retry policy", { source_id: "kept" });
    expect((await g.search("invoice", { kinds: ["passage"] })).hits).toHaveLength(1);
    const [link] = await store.matchEdges("words", {
      from_label: "SourceVersion",
      to_label: "Chunk",
      from_id: from_id!,
    });
    await store.deleteEdges("words", link!.props.id as string);
    await sameAsScan(g, store);
    expect((await g.search("invoice", { kinds: ["passage"] })).hits).toEqual([]);
    await g.close();
  });

  it("indexes a file written without it", async () => {
    const [g] = open("old.sqlite");
    await load(g);
    const before = await answers(g);
    await g.close();
    const db = new sqlite!.DatabaseSync(join(dir, "old.sqlite"));
    const names = db.prepare("SELECT type, name FROM sqlite_master WHERE name GLOB 'passage_*_v1*'").all();
    for (const { type, name } of names.reverse()) if (type !== "index") db.exec(`DROP ${type} IF EXISTS ${name}`);
    db.close();
    const [again, store] = open("old.sqlite");
    expect(await answers(again)).toEqual(before);
    await sameAsScan(again, store);
    await again.close();
  });
});
