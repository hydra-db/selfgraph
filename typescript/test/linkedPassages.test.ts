import { describe, expect, it, vi } from "vitest";
import type { RetrieveOptions, SelfGraph } from "../src/index.js";
import { PassageScan } from "../src/retrieval.js";
import { forEachStore, freshGraphs } from "./helpers.js";

const FILLER = "The committee met to discuss budgets, parking, lunch menus, and a long list of other small matters.";

async function quotedSources(g: SelfGraph, query: string, options: RetrieveOptions = {}): Promise<unknown[]> {
  const { context_records: records } = await g.retrieve(query, options);
  const versions = await g.store.matchNodes(g.namespace, "SourceVersion", { limit: 1000 });
  const sources = new Map(versions.map((v) => [v.id, v.source_id]));
  return records.filter((r) => r.kind === "passage").map((r) => sources.get(r.id.split(":chunk:")[0]!));
}

const QUESTION = "Who made the film Night Harbor?";

async function library(g: SelfGraph, scan: boolean): Promise<SelfGraph> {
  if (scan) Object.defineProperty(g.store, "passageIndex", { value: undefined });
  await g.insert.text("The film Night Harbor was directed by Ilse Brandt.", { source_id: "film" });
  await g.insert.text("Ilse Brandt grew up near the coast and studied in Tromso.", { source_id: "director" });
  for (let i = 0; i < 30; i++) {
    await g.insert.text(`A film about topic ${i} was shown. ${FILLER}`, { source_id: `film-${i}` });
  }
  return g;
}

async function retiredHome(g: SelfGraph, text: string, source_id: string): Promise<void> {
  const facts = {
    entities: [
      { type: "Person", name: "Ilse Brandt" },
      { type: "City", name: "Tromso" },
    ],
    relations: [{ from_entity: "person:ilse-brandt", type: "LIVES_IN", to_entity: "city:tromso" }],
  };
  await g.insert.text(text, { source_id, facts });
  const [home] = (await g.relations.list({ type: "LIVES_IN" })).items;
  await g.relations.end(home!.id);
}

await forEachStore("linked passages", (spec) => {
  const open = freshGraphs(spec, "linked");

  describe.each([
    ["the word index", false],
    ["a full read", true],
  ])("with %s", (_, scan) => {
    it("links stay within the wanted sources", async () => {
      const g = await library(open(), scan);
      expect(await quotedSources(g, QUESTION, { source_ids: ["film", "director"] })).toEqual(["film", "director"]);
      expect(await quotedSources(g, QUESTION, { source_ids: ["film", "film-1"] })).toEqual(["film", "film-1"]);
      const all = await quotedSources(g, QUESTION, { budget_tokens: 6000, max_passages: 20 });
      expect(all).toHaveLength(20);
      for (const n of [0, 1, 2, 5])
        expect(await quotedSources(g, QUESTION, { max_passages: n })).toEqual(all.slice(0, n));
    });

    it("a superseded passage a name leads to comes last", async () => {
      const g = await library(open(), scan);
      await retiredHome(g, "Ilse Brandt lives in Tromso.", "old");
      const found = await g.retrieve(QUESTION, { budget_tokens: 6000, max_passages: 60 });
      const passages = found.context_records.filter((r) => r.kind === "passage").map((r) => [r.source_id, r.labels]);
      expect(passages[0]).toEqual(["film", []]);
      expect(passages.slice(0, 5)).toContainEqual(["director", []]);
      expect(passages.at(-1)).toEqual(["old", ["superseded"]]);
      expect(await quotedSources(g, QUESTION, { max_passages: 20 })).not.toContain("old");
    });

    it("judges a few facts of a passage at a time, and all of them before it counts as superseded", async () => {
      const g = await library(open(), scan);
      const entities = Array.from({ length: 30 }, (_, i) => ({ type: "Film", name: `Reel ${i}` }));
      const facts = {
        entities: [{ type: "Person", name: "Ilse Brandt" }, ...entities],
        relations: entities.map((_, i) => ({
          from_entity: "person:ilse-brandt",
          type: "CUT",
          to_entity: `film:reel-${i}`,
        })),
      };
      await g.insert.text("Ilse Brandt cut thirty reels.", { source_id: "reels", facts });
      const labels = async (): Promise<string[]> => {
        const found = await g.retrieve(QUESTION, { budget_tokens: 6000, max_passages: 60, k: 1, depth: 0 });
        return found.context_records.find((r) => r.source_id === "reels")!.labels;
      };
      const cuts = (await g.relations.list({ type: "CUT", limit: 100 })).items.map((r) => r.id).sort();
      for (const id of cuts.slice(0, -1)) await g.relations.end(id);
      expect(await labels()).toEqual([]);
      await g.relations.end(cuts.at(-1)!);
      expect(await labels()).toEqual(["superseded"]);
    });

    it("a current copy in another source stands for a superseded link target", async () => {
      const g = await library(open(), scan);
      const text = "Ilse Brandt lives in Tromso.";
      await retiredHome(g, text, "old");
      await g.insert.text(text, { source_id: "copy", facts: {} });
      const found = await g.retrieve(QUESTION, { budget_tokens: 6000, max_passages: 60 });
      const same = found.context_records.filter((r) => r.kind === "passage" && r.text === text);
      expect(same.map((r) => [r.source_id, r.labels])).toEqual([["copy", []]]);
      expect((await quotedSources(g, QUESTION)).slice(0, 6)).toContain("copy");
      const old = await g.retrieve(QUESTION, { source_ids: ["film", "old"] });
      expect(old.context_records.filter((r) => r.kind === "passage").map((r) => [r.source_id, r.labels])).toEqual([
        ["film", []],
        ["old", ["superseded"]],
      ]);
    });

    it("a lone character is found inside longer runs, and a name leads on from there", async () => {
      const g = open();
      if (scan) Object.defineProperty(g.store, "passageIndex", { value: undefined });
      await g.insert.text("東京の茶は有名です。 Ilse Brandt.", { source_id: "tea" });
      await g.insert.text("Ilse Brandt grew up near the coast.", { source_id: "director" });
      await g.insert.text("我喜欢喝茶水。", { source_id: "water" });
      await g.insert.text("今天天气很好。", { source_id: "weather" });
      const found = await quotedSources(g, "茶");
      expect(found).toEqual(expect.arrayContaining(["water", "director"]));
      expect(found).not.toContain("weather");
      expect(await quotedSources(g, "茶", { source_ids: ["water", "weather"] })).toEqual(["water"]);
    });
  });

  it("retrieve follows a name from the best passage to the next", async () => {
    const g = open();
    await g.insert.text("The film Night Harbor was directed by Ilse Brandt.", { source_id: "film" });
    await g.insert.text("Ilse Brandt grew up near the coast and studied in Tromso.", { source_id: "director" });
    for (let i = 0; i < 30; i++) {
      await g.insert.text(`A film about topic ${i} was shown. ${FILLER}`, { source_id: `film-${i}` });
    }
    const found = await quotedSources(g, "Who made the film Night Harbor?");
    expect(found[0]).toBe("film");
    expect(found.slice(0, 5)).toContain("director");
  });

  it("a part of a name joined by of links too", async () => {
    const g = open();
    await g.insert.text("The prize went to the University of Tromso.", { source_id: "prize" });
    await g.insert.text("Tromso lies in the north.", { source_id: "town" });
    await g.insert.text(FILLER, { source_id: "other" });
    expect(await quotedSources(g, "who won the prize")).toEqual(["prize", "town"]);
  });

  it("a name many passages share links nothing", async () => {
    const g = open();
    await g.insert.text("The film Night Harbor was shown by Acme and Ilse Brandt.", { source_id: "film" });
    await g.insert.text("Ilse Brandt grew up near the coast.", { source_id: "director" });
    for (let i = 0; i < 70; i++) await g.insert.text(`Acme sells item ${i}. ${FILLER}`, { source_id: `item-${i}` });
    expect(await quotedSources(g, "Night Harbor")).toEqual(["film", "director"]);
  });

  it("two of the three best passages in one source are both quoted", async () => {
    const g = open();
    const parts = ["Rotate the signing key with keyctl every month.", "Rotate the signing key by hand after a leak."];
    const guide = `# Monthly\n\n${parts[0]}\n\n# Leaks\n\n${parts[1]}`;
    await g.insert.text(guide, { source_id: "guide", chunking: "markdown" });
    for (let i = 0; i < 25; i++) {
      await g.insert.text(`Note ${i} on the signing key. ${FILLER}`, { source_id: `note-${i}` });
    }
    for (const budget_tokens of [3000, 100_000]) {
      const { context } = await g.retrieve("rotate the signing key", { budget_tokens });
      for (const part of parts) expect(context).toContain(part);
    }
    const found = await quotedSources(g, "rotate the signing key");
    expect(found.slice(0, 3).filter((id) => id === "guide")).toHaveLength(2);
    expect(found.length).toBeGreaterThan(6);
  });

  it("a name at the end of a sentence links", async () => {
    const g = open();
    const film = "The film Night Harbor was directed by Ilse Brandt. Production began in May.";
    await g.insert.text(film, { source_id: "film" });
    await g.insert.text("Ilse Brandt grew up near the coast.", { source_id: "director" });
    await g.insert.text(FILLER, { source_id: "other" });
    expect(await quotedSources(g, "Night Harbor")).toEqual(["film", "director"]);
  });

  it("a query that leads to no names looks none up", async () => {
    const g = open();
    await g.insert.text("The film Night Harbor was directed by Ilse Brandt.", { source_id: "film" });
    g.store.passageIndex = undefined;
    const holders = vi.spyOn(PassageScan.prototype, "passageHolders");
    try {
      await g.retrieve("zebra quilt");
      expect(holders).not.toHaveBeenCalled();
      await g.retrieve("Night Harbor");
      expect(holders).toHaveBeenCalledOnce();
    } finally {
      holders.mockRestore();
    }
  });
});
