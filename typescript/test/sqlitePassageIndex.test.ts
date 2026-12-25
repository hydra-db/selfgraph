import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SelfGraph, SQLiteStore } from "../src/index.js";
import type { PassageSource } from "../src/protocols.js";
import { PassageScan, passageDocs, passageWords } from "../src/retrieval.js";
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
const WORDS = ["invoice", "retry", "policy", "acme", "zurich", "owner", "日本", "検索", "zzz"];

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
  const snapshot = async (store: SQLiteStore): Promise<Map<string, unknown[]>> => {
    await store.initialize();
    const [rows, held] = (await store.passageIndex("words", WORDS))!;
    const orders = await store.passageOrders([...rows.keys()]);
    return new Map(
      [...rows.values()].map(({ no, id, ...row }) => [
        id,
        [row, (held.get(no) ?? []).sort((a, b) => a[0] - b[0]), orders.get(no)],
      ]),
    );
  };
  const answers = async (g: SelfGraph): Promise<unknown[]> => {
    const found: unknown[] = [];
    for (const query of QUERIES) {
      found.push((await g.search(query, { kinds: ["passage"], k: 50 })).hits, (await g.retrieve(query)).context);
    }
    return found;
  };
  const sameAsScan = async (g: SelfGraph, store: SQLiteStore): Promise<void> => {
    passageDocs.clear();
    const indexed = await answers(g);
    expect(passageDocs.size).toBe(0);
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
  const indexed = (name: string): unknown[] => {
    const db = new sqlite!.DatabaseSync(join(dir, name));
    const rows = db
      .prepare("SELECT no, id, (SELECT count(*) FROM passage_chunks_v1_dirty) AS n FROM passage_chunks_v1")
      .all();
    db.close();
    return rows;
  };

  it("holds the words of every current chunk", async () => {
    const [g, store] = open("words.sqlite");
    await load(g);
    const found = await snapshot(store);
    const chunks = await store.matchNodes("words", "Chunk", { limit: 1000 });
    expect([...found.keys()].sort()).toEqual(chunks.map((c) => c.id).sort());
    for (const { id, section, text } of chunks) {
      const [length, counts, order, digests] = passageWords((section as string) || "", (text as string).trim());
      const [identity, quoted, body] = digests;
      const version = (id as string).split(":chunk:")[0];
      const held = [...counts]
        .map(([word, n], at) => [at, word, n])
        .filter(([, word]) => WORDS.includes(word as string));
      expect(found.get(id as string)).toEqual([{ version, identity, quoted, body, length }, held, order]);
    }
    const words = [...found.values()].flatMap(([, held]) =>
      (held as Array<[number, string, number]>).map(([, w]) => w),
    );
    expect(new Set(words)).toEqual(new Set(WORDS.slice(0, -1)));
    await g.close();
  });

  it("equals an index built anew after edits", async () => {
    const [g, store] = open("edits.sqlite");
    await load(g);
    const before = await snapshot(store);
    await g.insert.text("Mara owns the invoice retry now.", { source_id: "s1", replace_source: true });
    await g.sources.retire("s2");
    await g.sources.erase("s3");
    await g.insert.text("A new invoice error.", { source_id: "late" });
    const edited = await snapshot(store);
    expect(edited).not.toEqual(before);
    await g.close();
    const db = new sqlite!.DatabaseSync(join(dir, "edits.sqlite"));
    const names = db.prepare("SELECT type, name FROM sqlite_master WHERE name GLOB 'passage_*_v1*'").all();
    for (const { type, name } of names.reverse()) if (type !== "index") db.exec(`DROP ${type} IF EXISTS ${name}`);
    db.close();
    const [again, rebuilt] = open("edits.sqlite");
    expect(await snapshot(rebuilt)).toEqual(edited);
    await again.close();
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

  it("ranks like a scan through edits and erasure", async () => {
    const [g, store] = open("ranked.sqlite");
    await load(g);
    await sameAsScan(g, store);
    await g.insert.text("Mara owns the invoice retry now.", { source_id: "s1", replace_source: true });
    await g.sources.retire("s2");
    await g.sources.erase("s3");
    await g.insert.text("A new invoice error.", { source_id: "late" });
    await sameAsScan(g, store);
    await g.close();
  });

  it("serves a new process without counting any passage again", async () => {
    const [g] = open("process.sqlite");
    await load(g);
    const { hits } = await g.search("invoice retry", { kinds: ["passage"], k: 50 });
    await g.close();
    const before = indexed("process.sqlite");
    expect(before.length).toBeGreaterThan(0);
    const flags = ["--store", "sqlite", "--uri", join(dir, "process.sqlite"), "--namespace", "words"];
    const found = runCli([...flags, "search", "invoice retry", "--kind", "passage", "--k", "50"]);
    expect(found.code, found.err).toBe(0);
    expect((found.out as { hits: unknown }).hits).toEqual(JSON.parse(JSON.stringify(hits)));
    expect(hits.length).toBeGreaterThan(0);
    expect(indexed("process.sqlite")).toEqual(before);
  });

  it("reads only the passages of an entity's sources in retrieve by id", async () => {
    const [g] = open("by-id.sqlite");
    await load(g);
    await g.insert.facts({ entities: [{ type: "Person", name: "Nobody Known" }] });
    for (let i = 0; i < 8; i++) await g.insert.text(`Ilse Brandt reads book ${i}.`, { source_id: `ilse${i}` });
    passageDocs.clear();
    await g.retrieve(null, { entity_ids: ["person:nobody-known"] });
    expect(passageDocs.size).toBe(0);
    const { context_records: records } = await g.retrieve(null, { entity_ids: ["thing:ilse-brandt"], depth: 0 });
    expect(records.filter((r) => r.kind === "passage")).toHaveLength(8);
    expect(passageDocs.size).toBe(8);
    expect(indexed("by-id.sqlite")).toEqual([]);
    await g.close();
  });

  it("gives what a scan gives", async () => {
    const [g, store] = open("scan.sqlite");
    await load(g);
    await store.initialize();
    const read = async (source: PassageSource): Promise<unknown[]> => {
      const [rows, held] = (await source.passageIndex("words", WORDS))!;
      const orders = await source.passageOrders([...held.keys()]);
      const names = await source.passageHolders("words", [["acme"], ["acme", "mara"], ["zzz"]], 1000);
      const found = [...rows.values()].map(({ no, id, ...row }) => [
        id,
        [row, (held.get(no) ?? []).sort((a, b) => a[0] - b[0]), orders.get(no)],
      ]);
      return [
        new Map(found as Array<[string, unknown]>),
        names.map((nos) => new Set([...nos].map((no) => rows.get(no)!.id))),
      ];
    };
    const indexed = await read(store);
    expect(await read(new PassageScan(store, "words", null, null))).toEqual(indexed);
    expect((indexed[1] as Array<Set<string>>).map((ids) => ids.size > 0)).toEqual([true, true, false]);
    const version = [...(indexed[0] as Map<string, unknown>).keys()][0]!.split(":chunk:")[0]!;
    const [only] = await new PassageScan(store, "words", null, [version]).passageIndex("words", []);
    expect(new Set([...only.values()].map((row) => row.version))).toEqual(new Set([version]));
    await g.close();
  });

  it("follows a node that stops or starts being a chunk", async () => {
    const [g, store] = open("relabelled.sqlite");
    await g.insert.text("the invoice retry policy", { source_id: "kept" });
    const before = await snapshot(store);
    const db = new sqlite!.DatabaseSync(join(dir, "relabelled.sqlite"));
    const marked: unknown[] = [];
    for (const label of ["Chunk", "Other", "Chunk"]) {
      db.prepare("UPDATE nodes SET label = ? WHERE id = ?").run(label, [...before.keys()][0]!);
      marked.push(db.prepare("SELECT count(*) AS n FROM passage_chunks_v1_dirty").get()!.n);
      expect(await snapshot(store)).toEqual(label === "Chunk" ? before : new Map());
    }
    db.close();
    expect(marked).toEqual([0, 1, 1]);
    await g.close();
  });

  it("drops a passage whose link is deleted", async () => {
    const [g, store] = open("unlinked.sqlite");
    const { source_version: from_id } = await g.insert.text("the invoice retry policy", { source_id: "kept" });
    expect((await snapshot(store)).size).toBe(1);
    const [link] = await store.matchEdges("words", {
      from_label: "SourceVersion",
      to_label: "Chunk",
      from_id: from_id!,
    });
    await store.deleteEdges("words", link!.props.id as string);
    expect((await snapshot(store)).size).toBe(0);
    await g.close();
  });
});
