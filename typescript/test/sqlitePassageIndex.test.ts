import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SelfGraph, SQLiteStore } from "../src/index.js";
import type { PassageSource } from "../src/protocols.js";
import { PassageScan, passageDocs } from "../src/retrieval.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");
const QUERIES = [
  "invoice retry policy",
  "Who owns the invoice retry?",
  "parseInvoiceLine error handling",
  "Zürich office",
  "日本語の検索",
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
      const { hits } = await g.search(query, { kinds: ["passage"], k: 50, explain: true });
      found.push(hits, (await g.retrieve(query)).context);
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
    const source = (await store.getNode("words", "SourceVersion", version))!.source_id as string;
    const [only] = await new PassageScan(store, "words", null, new Set([source])).passageIndex("words", []);
    expect(only.size).toBeGreaterThan(0);
    expect(new Set([...only.values()].map((row) => row.version))).toEqual(new Set([version]));
    await g.close();
  });

  it("lets timers run between the batches that build the index", async () => {
    const [g, store] = open("batches.sqlite");
    for (let i = 0; i < 1100; i++) await g.insert.text(`invoice number ${i}`, { source_id: `s${i}` });
    const waiting = new sqlite!.DatabaseSync(join(dir, "batches.sqlite"));
    const left = waiting.prepare("SELECT count(*) AS n FROM passage_chunks_v1_dirty");
    const seen = new Set<unknown>();
    const timer = setInterval(() => seen.add(left.get()!.n), 0);
    const [rows] = (await store.passageIndex("words", ["invoice"]))!;
    clearInterval(timer);
    waiting.close();
    expect(rows.size).toBe(1100);
    expect([...seen].filter((n) => (n as number) > 0 && (n as number) < 1100)).not.toEqual([]);
    await g.close();
  });

  it("leaves a transaction that throws beside the build rolled back", async () => {
    const [g, store] = open("beside.sqlite");
    for (let i = 0; i < 1100; i++) await g.insert.text(`invoice number ${i}`, { source_id: `s${i}` });
    const building = store.passageIndex("words", ["invoice"]);
    const thrown: Array<Promise<unknown>> = [];
    for (let i = 0; i < 40; i++) {
      const undone = store.transaction(async (tx) => {
        await tx.upsertNode("words", "Entity", `undone${i}`, { name: `undone${i}` });
        await tx.upsertNode("words", "Entity", `late${i}`, { name: `late${i}` });
        throw new Error("undo");
      });
      thrown.push(undone.catch(() => null));
      for (let turn = 0; turn < i % 7; turn++) await null;
      if (i % 5 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    await Promise.all(thrown);
    expect((await building)![0].size).toBe(1100);
    expect(await store.countNodesInNs("words", "Entity")).toBe(0);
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
