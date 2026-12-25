import { expect, it, vi } from "vitest";
import type { SelfGraph } from "../src/index.js";
import { PassageScan } from "../src/retrieval.js";
import { forEachStore, freshGraphs } from "./helpers.js";

const FILLER = "The committee met to discuss budgets, parking, lunch menus, and a long list of other small matters.";

async function quotedSources(g: SelfGraph, query: string): Promise<unknown[]> {
  const { context_records: records } = await g.retrieve(query);
  const versions = await g.store.matchNodes(g.namespace, "SourceVersion", { limit: 1000 });
  const sources = new Map(versions.map((v) => [v.id, v.source_id]));
  return records.filter((r) => r.kind === "passage").map((r) => sources.get(r.id.split(":chunk:")[0]!));
}

await forEachStore("linked passages", (spec) => {
  const open = freshGraphs(spec, "linked");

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

  it("a name many passages share links nothing", async () => {
    const g = open();
    await g.insert.text("The film Night Harbor was shown by Acme and Ilse Brandt.", { source_id: "film" });
    await g.insert.text("Ilse Brandt grew up near the coast.", { source_id: "director" });
    for (let i = 0; i < 70; i++) await g.insert.text(`Acme sells item ${i}. ${FILLER}`, { source_id: `item-${i}` });
    expect(await quotedSources(g, "Night Harbor")).toEqual(["film", "director"]);
  });

  it("a name at the end of a sentence links", async () => {
    const g = open();
    const film = "The film Night Harbor was directed by Ilse Brandt. Production began in May.";
    await g.insert.text(film, { source_id: "film" });
    await g.insert.text("Ilse Brandt grew up near the coast.", { source_id: "director" });
    await g.insert.text(FILLER, { source_id: "other" });
    expect(await quotedSources(g, "Night Harbor")).toEqual(["film", "director"]);
  });

  it("passages take the space of relations that only say two things are related", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `person:person-number-${i}`);
    for (const [type, saysMore] of [
      ["RELATED_TO", false],
      ["KNOWS", true],
    ] as const) {
      const g = open();
      await g.insert.facts({
        entities: ids.map((_, i) => ({ type: "Person", name: `Person Number ${i}` })),
        relations: ids.slice(1).map((other) => ({ from_entity: ids[0]!, type, to_entity: other })),
      });
      for (let i = 0; i < 12; i++) {
        const text = `Person Number 0 wrote note ${i}. ${FILLER.repeat(3)}`;
        await g.insert.text(text, { source_id: `note-${i}`, facts: {} });
      }
      const { context_records: records } = await g.retrieve("Person Number 0 note", { budget_tokens: 1000 });
      const count = (kind: string): number => records.filter((r) => r.kind === kind).length;
      if (saysMore) {
        expect(count("relation")).toBeGreaterThanOrEqual(10);
        expect(count("passage")).toBeLessThanOrEqual(8);
      } else expect(count("passage")).toBeGreaterThanOrEqual(10);
    }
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
