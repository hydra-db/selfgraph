import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import * as ids from "../src/ids.js";
import { type FactsInput, type LLMClient, type SelfGraph, ValidationError } from "../src/index.js";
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

const NUL_QUOTE_MESSAGE = "evidence quote cannot contain NUL or unpaired surrogate characters";

const MEMORY: FactsInput = {
  entities: [
    { type: "Person", name: "Ann Lee" },
    { type: "Tool", name: "Stripe" },
    { type: "Tool", name: "Adyen" },
    { type: "Practice", name: "Mocks" },
  ],
  preferences: [
    { subject_entity: "person:ann-lee", key: "practice", value_entity: "practice:mocks", stance: "disinterest" },
  ],
  decisions: [{ title: "Use Stripe", outcome_entity: "tool:stripe", status: "active" }],
};
const ADYEN: FactsInput = {
  entities: [{ type: "Tool", name: "Adyen" }],
  decisions: [{ title: "Use Adyen", outcome_entity: "tool:adyen", status: "active" }],
};

/** List a relation's evidence as tuples. @param g (SelfGraph): the graph. @param id (string): the relation id. @return (Promise<Array<Array<string | null>>>): source id, version, and quote per record. */
async function evidenceOf(g: SelfGraph, id: string): Promise<Array<Array<string | null>>> {
  return (await g.relations.evidence(id)).items.map((ev) => [ev.source_id, ev.source_version, ev.quote ?? null]);
}

const INVENTED = "The heap dump proves a cache leak in module X with 99% certainty.";

function withEvidence(...evidence: Array<Record<string, unknown>>): FactsInput {
  return { ...FACTS, relations: [{ ...FACTS.relations![0]!, evidence }] } as FactsInput;
}

const repeated = "Bob Diaz joined Payments. Later, Bob Diaz joined Payments.";

type Located = [string, string | null, string | null, number | null, number | null];

async function located(g: SelfGraph, id: string): Promise<Located[]> {
  const rows: Located[] = (await g.relations.evidence(id)).items.map((ev) => [
    ev.source_id,
    ev.quote ?? null,
    ev.chunk_id ?? null,
    ev.start_offset ?? null,
    ev.end_offset ?? null,
  ]);
  return rows.sort((a, b) => (a[0] === b[0] ? (a[3] ?? -1) - (b[3] ?? -1) : a[0] < b[0] ? -1 : 1));
}

/** A fake LLM that lists Ann Lee and Payments and Ann Lee LEADS Payments. @return (LLMClient & { calls: number }): the client, counting its calls. */
function leadsLlm(): LLMClient & { calls: number } {
  const llm = {
    calls: 0,
    async generate({ output }: Parameters<LLMClient["generate"]>[0]) {
      llm.calls += 1;
      const fields = (output as unknown as { shape: Record<string, unknown> }).shape;
      if ("entities" in fields) {
        return {
          entities: [
            { type: "Person", name: "Ann Lee", aliases: [] },
            { type: "Team", name: "Payments", aliases: [] },
          ],
        } as never;
      }
      if ("relations" in fields) {
        return {
          relations: [{ from_name: "Ann Lee", type: "LEADS", to_name: "Payments", properties: {}, event_time: null }],
        } as never;
      }
      return ("preferences" in fields ? { preferences: [] } : { decisions: [] }) as never;
    },
  };
  return llm;
}

await forEachStore("insert.text with facts", (spec) => {
  const open = freshGraphs(spec, "withfacts");

  it("keeps text without a source_id as a source under its digest", async () => {
    const g = open();
    const text = "Priya Shah leads the payments team at Acme.";
    const first = await g.insert.text(text);
    expect(first.source_id).toBe("text:3025acfb3ad7c4261025cb9e");
    expect((await g.retrieve("who leads payments")).context.split("\n")[0]).toBe(`SOURCE | ${text}`);
    const again = await g.insert.text(text);
    expect([again.source_id, again.source_version, again.status]).toEqual([
      first.source_id,
      first.source_version,
      "unchanged",
    ]);
  });

  it("1655 extract writes nothing and its facts store as insert.text would", async () => {
    const llm = leadsLlm();
    const g = open({ llm, extraction: "llm" });
    const facts = await g.insert.extract(TEXT, { source_id: "doc1" });
    expect(facts.entities.map((e) => [e.type, e.name])).toEqual([
      ["Person", "Ann Lee"],
      ["Team", "Payments"],
    ]);
    expect([(await g.entities.list()).items, (await g.sources.list()).items]).toEqual([[], []]);
    const calls = llm.calls;
    const stored = await g.insert.text(TEXT, { source_id: "doc1", facts: JSON.parse(JSON.stringify(facts)) });
    expect(llm.calls).toBe(calls);
    const direct = open({ llm, extraction: "llm" });
    const extracted = await direct.insert.text(TEXT, { source_id: "doc1" });
    expect(stored.relations.map((r) => r.id)).toEqual(extracted.relations.map((r) => r.id));
    expect(await evidenceOf(g, stored.relations[0]!.id)).toEqual(await evidenceOf(direct, extracted.relations[0]!.id));
  });

  it("1800 extract chunks at the sizes insert.text stores", async () => {
    const llm = leadsLlm();
    const text = Array(12).fill(TEXT).join(" ");
    const sizes = { chunk_size: 32, chunk_overlap: 8 };
    const g = open({ llm, extraction: "llm" });
    const facts = await g.insert.extract(text, { source_id: "doc1", ...sizes });
    const stored = await g.insert.text(text, { source_id: "doc1", facts, ...sizes });
    const direct = open({ llm, extraction: "llm" });
    const extracted = await direct.insert.text(text, { source_id: "doc1", ...sizes });
    const cited = async (graph: SelfGraph, id: string) =>
      (await graph.relations.evidence(id)).items.map((ev) => [ev.source_version, ev.chunk_id]).sort();
    const chunks = await cited(g, stored.relations[0]!.id);
    expect(chunks).toEqual(await cited(direct, extracted.relations[0]!.id));
    expect(new Set(chunks.map(([, chunk]) => chunk!.split(":chunk:")[0]))).toEqual(new Set([stored.source_version]));
  });

  it("1801 extracted facts stored with their text leave a sync of it unchanged", async () => {
    const llm = leadsLlm();
    const text = Array(12).fill(TEXT).join(" ");
    const g = open({ llm, extraction: "llm" });
    for (const [sid, extra] of [
      ["doc1", {}],
      ["doc2", { instructions: { relations: "Only payments teams." } }],
    ] as const) {
      const facts = await g.insert.extract(text, { source_id: sid, chunk_size: 32, ...extra });
      const stored = await g.insert.text(text, {
        source_id: sid,
        facts: JSON.parse(JSON.stringify(facts)),
        chunk_size: 32,
      });
      expect(stored.tiers.extraction ?? null).toBe(sid === "doc1" ? "llm" : null);
    }
    const calls = llm.calls;
    const again = await g.insert.text(text, { source_id: "doc1", chunk_size: 32 });
    expect(again.warnings.map((w) => w.code)).toEqual(["source_unchanged"]);
    let synced = await g.insert.sync({ doc1: text }, { chunk_size: 32 });
    expect(synced.sources.map((s) => [s.source_id, s.status])).toEqual([["doc1", "unchanged"]]);
    expect(llm.calls).toBe(calls);
    synced = await g.insert.sync({ doc2: text }, { chunk_size: 32 });
    expect(synced.sources.map((s) => [s.source_id, s.status])).toEqual([["doc2", "updated"]]);
  });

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

  it("retires what the facts no longer state on replace_source with the same text", async () => {
    const g = open();
    const joined = { from_entity: "person:bob-diaz", type: "JOINED", to_entity: "team:payments" };
    const both = {
      entities: [...FACTS.entities!, { type: "Person", name: "Bob Diaz" }],
      relations: [...FACTS.relations!, joined],
    } as FactsInput;
    const first = await g.insert.text(TEXT, { source_id: "doc1", facts: both });
    const [leads, bob] = ["LEADS", "JOINED"].map((kind) => first.relations.find((r) => r.type === kind)!.id);
    const second = await g.insert.text(TEXT, { source_id: "doc1", replace_source: true, facts: FACTS });
    expect(second.source_version).toBe(first.source_version);
    expect(second.source_diff).toEqual({ kept: [leads], added: [], retired: [bob] });
    expect(second.warnings.map((w) => [w.code, w.message])).toEqual([
      ["fact_retired_by_source", `relation ${bob} was retired: source doc1 no longer states it`],
    ]);
    const versions = await g.relations.versions(bob!);
    expect(versions.map((v) => [v.is_current, v.invalidated_by])).toEqual([[false, second.source_version]]);
  });

  it("retires what the facts no longer state on replace_source back to an older text", async () => {
    const g = open();
    const uses = (...tools: string[]): FactsInput => ({
      entities: [{ type: "Person", name: "Ann Lee" }, ...tools.map((t) => ({ type: "Tool", name: t }))],
      relations: tools.map((t) => ({ from_entity: "person:ann-lee", type: "USES", to_entity: `tool:${t}` })),
    });
    const first = await g.insert.text("Ann uses x, y and z.", { source_id: "a", facts: uses("x", "y", "z") });
    const [x, y] = ["x", "y"].map((t) => first.relations.find((r) => r.to_entity === `tool:${t}`)!.id);
    const second = await g.insert.text("Ann uses x, y and w.", {
      source_id: "a",
      replace_source: true,
      facts: uses("x", "y", "w"),
    });
    const w = second.relations.find((r) => r.to_entity === "tool:w")!.id;
    await g.insert.text("Ann uses w.", { source_id: "b", facts: uses("w") });
    const third = await g.insert.text("Ann uses x, y and z.", {
      source_id: "a",
      replace_source: true,
      facts: uses("x"),
    });
    expect(third.source_version).toBe(first.source_version);
    expect(third.source_diff!.retired).toEqual([y]);
    expect(third.warnings.map((wr) => [wr.code, wr.message])).toEqual([
      ["fact_retired_by_source", `relation ${y} was retired: source a no longer states it`],
    ]);
    expect(await g.relations.get(y!)).toBeNull();
    expect([(await g.relations.get(x!))!.source_count, (await g.relations.get(w))!.source_count]).toEqual([1, 1]);
  });

  it("keeps every part of a version written over several calls with restate off", async () => {
    const g = open();
    const worksAt = (...names: string[]): FactsInput => ({
      entities: [{ type: "Company", name: "Acme" }, ...names.map((n) => ({ type: "Person", name: n }))],
      relations: names.map((n) => ({
        from_entity: `person:${n.toLowerCase()}`,
        type: "WORKS_AT",
        to_entity: "company:acme",
      })),
    });
    const first = await g.insert.text("v1", {
      source_id: "doc",
      facts: worksAt("Ann", "Bob", "Cy", "Dee", "Eve", "Fay"),
    });
    const fay = first.relations.find((r) => r.from_entity === "person:fay")!.id;
    await g.insert.text("v2", { source_id: "doc", facts: worksAt("Ann", "Bob") });
    await g.insert.text("v2", { source_id: "doc", facts: worksAt("Cy", "Dee") });
    const last = await g.insert.text("v2", {
      source_id: "doc",
      replace_source: true,
      restate: false,
      facts: worksAt("Eve"),
    });
    expect(last.source_diff!.retired).toEqual([fay]);
    expect((await g.relations.list()).items.map((r) => r.from_entity).sort()).toEqual([
      "person:ann",
      "person:bob",
      "person:cy",
      "person:dee",
      "person:eve",
    ]);
    const counts = await Promise.all(first.relations.map(async (r) => (await g.relations.versions(r.id)).length));
    expect(new Set(counts)).toEqual(new Set([1]));
  });

  it.each([{ facts: FACTS }, { replace_source: true }])("rejects restate off with only %o", async (extra) => {
    const g = open();
    const error = await g.insert
      .text(TEXT, { source_id: "doc1", restate: false, ...extra })
      .catch((exc: unknown) => exc);
    expect(error).toBeInstanceOf(ValidationError);
    expect([(error as ValidationError).code, (error as ValidationError).field]).toEqual([
      "invalid_argument",
      "restate",
    ]);
    expect((error as ValidationError).message).toBe(
      "restate needs replace_source and facts: it finishes a version written over several insert.text calls",
    );
    expect((await g.entities.list()).items).toEqual([]);
  });

  it("retires preferences and reverses decisions only older versions stated on replace_source", async () => {
    const g = open();
    const first = await g.insert.text("Ann avoids mocks. Use Stripe.", { source_id: "note", facts: MEMORY });
    const [pref, dec] = [first.preferences[0]!, first.decisions[0]!];
    const replace = { source_id: "note", replace_source: true, facts: ADYEN };
    const second = await g.insert.text("Use Adyen.", replace);
    const reason = "only older versions of source note stated it";
    expect(second.warnings.map((w) => [w.code, w.message]).sort()).toEqual([
      ["fact_retired_by_source", `decision ${dec.id} was marked reversed: ${reason}`],
      ["fact_retired_by_source", `preference ${pref.id} was retired: ${reason}`],
    ]);
    const decisions = (await g.decisions.list()).items.map((d) => [d.title, d.status]).sort();
    expect(decisions).toEqual([
      ["Use Adyen", "active"],
      ["Use Stripe", "reversed"],
    ]);
    const [retired] = await g.preferences.versions(pref.id);
    expect([retired!.is_current, retired!.invalidated_by]).toEqual([false, second.source_version]);
    expect((await g.retrieve("what does Ann think of mocks")).context).not.toContain("Mocks");
    expect((await g.insert.text("Use Adyen.", replace)).warnings).toEqual([]);
  });

  it("keeps preferences and decisions another source states on replace_source", async () => {
    const g = open();
    const first = await g.insert.text("Ann avoids mocks. Use Stripe.", { source_id: "note", facts: MEMORY });
    await g.insert.text("Ann avoids mocks. Use Stripe.", { source_id: "other", facts: MEMORY });
    const second = await g.insert.text("Use Adyen.", { source_id: "note", replace_source: true, facts: ADYEN });
    expect(second.warnings).toEqual([]);
    expect((await g.preferences.get(first.preferences[0]!.id))!.is_current).toBe(true);
    expect((await g.decisions.get(first.decisions[0]!.id))!.status).toBe("active");
    const third = await g.insert.text("Use Adyen.", { source_id: "other", replace_source: true, facts: ADYEN });
    expect(third.warnings.map((w) => w.code)).toEqual(["fact_retired_by_source", "fact_retired_by_source"]);
    expect(await g.preferences.get(first.preferences[0]!.id)).toBeNull();
    expect((await g.decisions.get(first.decisions[0]!.id))!.status).toBe("reversed");
  });

  it("leaves a hand-written preference or decision current when a source drops it", async () => {
    const g = open();
    await g.entities.create("Ann Lee", "Person");
    await g.entities.create("Mocks", "Practice");
    const pref = await g.preferences.create("person:ann-lee", "practice", "practice:mocks", { stance: "disinterest" });
    const dec = await g.decisions.create("Use Stripe", { status: "active" });
    const stated = { ...MEMORY, decisions: [{ title: "Use Stripe", status: "active" as const }] };
    await g.insert.text("Ann avoids mocks. Use Stripe.", { source_id: "note", facts: stated });
    const second = await g.insert.text("Use Adyen.", { source_id: "note", replace_source: true, facts: ADYEN });
    expect(second.warnings).toEqual([]);
    expect((await g.preferences.get(pref.id))!.is_current).toBe(true);
    expect((await g.decisions.get(dec.id))!.status).toBe("active");
  });

  it("keeps a preference written by hand after a source retired it", async () => {
    const stated = { entities: MEMORY.entities, preferences: MEMORY.preferences };
    const drop = { source_id: "note", replace_source: true, facts: ADYEN };
    for (const byHand of [true, false]) {
      const g = open();
      const [pref] = (await g.insert.text("Ann avoids mocks.", { source_id: "note", facts: stated })).preferences;
      await g.insert.text("Use Adyen.", drop);
      if (byHand) await g.preferences.create("person:ann-lee", "practice", "practice:mocks", { stance: "disinterest" });
      await g.insert.text("Ann avoids mocks.", { source_id: "note", replace_source: true, facts: stated });
      const last = await g.insert.text("Use Adyen.", drop);
      const retired = `preference ${pref!.id} was retired: source note no longer states it`;
      expect(last.warnings.map((w) => w.message).includes(retired)).toBe(!byHand);
      expect((await g.preferences.get(pref!.id)) !== null).toBe(byHand);
    }
  });

  it.each([true, false])(
    "brings back the preference another source states when its opposite stance is withdrawn (removed %s)",
    async (removed) => {
      const g = open();
      const avoids = MEMORY.preferences![0]!;
      const likes = { entities: MEMORY.entities, preferences: [{ ...avoids, stance: "preference" as const }] };
      const [pref] = (await g.insert.text("Ann likes mocks.", { source_id: "likes", facts: likes })).preferences;
      await g.insert.text("Ann avoids mocks.", { source_id: "avoids", facts: { ...MEMORY, decisions: [] } });
      expect(await g.preferences.get(pref!.id)).toBeNull();
      if (removed) await g.insert.sync({ avoids: "" });
      else await g.insert.text("Use Adyen.", { source_id: "avoids", replace_source: true, facts: ADYEN });
      const items = (await g.preferences.list("person:ann-lee")).items;
      expect(items.map((p) => [p.id, p.stance])).toEqual([[pref!.id, "preference"]]);
    },
  );

  it("brings back a preference the text states again on replace_source", async () => {
    const g = open();
    const first = await g.insert.text("Ann avoids mocks. Use Stripe.", { source_id: "note", facts: MEMORY });
    const second = await g.insert.text("Use Adyen.", { source_id: "note", replace_source: true, facts: ADYEN });
    const back = { source_id: "note", replace_source: true, facts: MEMORY };
    const third = await g.insert.text("Ann avoids mocks. Use Stripe.", back);
    expect(third.preferences.map((p) => p.is_current)).toEqual([true]);
    const versions = await g.preferences.versions(first.preferences[0]!.id);
    expect(versions.map((v) => [v.is_current, v.invalidated_by ?? null]).sort()).toEqual([
      [false, second.source_version],
      [true, null],
    ]);
    expect((await g.preferences.get(first.preferences[0]!.id))!.is_current).toBe(true);
    expect((await g.decisions.get(first.decisions[0]!.id))!.status).toBe("active");
  });

  const STATED: FactsInput = { ...MEMORY, decisions: [{ title: "Use Stripe", outcome_entity: "tool:stripe" }] };

  it.each([false, true])(
    "brings back a decision its source reversed, not one reversed by hand, when the text states it again (removed %s)",
    async (removed) => {
      const g = open();
      const [dec] = (await g.insert.text("Use Stripe.", { source_id: "note", facts: STATED })).decisions;
      if (removed) await g.insert.sync({ note: "" });
      else await g.insert.text("Use Adyen.", { source_id: "note", replace_source: true, facts: ADYEN });
      expect((await g.decisions.get(dec!.id))!.status).toBe("reversed");
      await g.insert.text("Use Stripe.", { source_id: "note", replace_source: true, facts: STATED });
      expect((await g.decisions.get(dec!.id))!.status).toBe("completed");
      await g.decisions.update(dec!.id, { status: "reversed" });
      await g.insert.text("Use Stripe. Fees are low.", { source_id: "note", replace_source: true, facts: STATED });
      expect((await g.decisions.get(dec!.id))!.status).toBe("reversed");
    },
  );

  it("keeps a reversal the replacing text states when a later version gives no status", async () => {
    const g = open();
    const [dec] = (await g.insert.text("Use Stripe.", { source_id: "note", facts: STATED })).decisions;
    const reversed: FactsInput = { ...MEMORY, decisions: [{ ...STATED.decisions![0]!, status: "reversed" }] };
    await g.insert.text("Stripe was dropped.", { source_id: "note", replace_source: true, facts: reversed });
    expect((await g.decisions.get(dec!.id))!.status).toBe("reversed");
    await g.insert.text("Use Stripe, dropped.", { source_id: "note", replace_source: true, facts: STATED });
    expect((await g.decisions.get(dec!.id))!.status).toBe("reversed");
  });

  it.each([false, true])("retires preferences and decisions an entity merge moved (unmerge %s)", async (unmerge) => {
    const g = open();
    const relations = [{ from_entity: "person:ann-lee", type: "USES", to_entity: "tool:stripe" }];
    const decisions = [{ ...MEMORY.decisions![0]!, actor_entity: "person:ann-lee" }];
    const facts = { ...MEMORY, relations, decisions };
    const first = await g.insert.text("Ann avoids mocks. Ann uses Stripe.", { source_id: "note", facts });
    await g.entities.create("Annie", "Person");
    const moved = await g.entities.merge("person:annie", "person:ann-lee");
    if (unmerge) await g.entities.unmerge(moved.merges[0]!.id);
    const held = unmerge ? first : moved;
    const [rel, pref, dec] = [held.relations[0]!, held.preferences[0]!, held.decisions[0]!];
    const second = await g.insert.text("Use Adyen.", { source_id: "note", replace_source: true, facts: ADYEN });
    const reason = "only older versions of source note stated it";
    expect(second.warnings.map((w) => w.message).sort()).toEqual([
      `decision ${dec.id} was marked reversed: ${reason}`,
      `preference ${pref.id} was retired: ${reason}`,
      `relation ${rel.id} was retired: ${reason}`,
    ]);
    expect(await g.preferences.get(pref.id)).toBeNull();
    expect((await g.decisions.get(dec.id))!.status).toBe("reversed");
  });

  it("drops the source evidence of the preferences and decisions an entity delete removes", async () => {
    const g = open();
    const adyen = { subject_entity: "person:ann-lee", key: "tool", value_entity: "tool:adyen" };
    const facts = { ...MEMORY, preferences: [...MEMORY.preferences!, adyen] };
    const first = await g.insert.text("Ann avoids mocks. Use Stripe.", { source_id: "note", facts });
    const kept = first.preferences.find((p) => p.value_entity === "tool:adyen")!.id;
    await g.entities.delete("practice:mocks");
    await g.entities.delete("tool:stripe");
    await g.entities.create("Mocks", "Practice");
    await g.entities.create("Stripe", "Tool");
    const pref = await g.preferences.create("person:ann-lee", "practice", "practice:mocks", { stance: "disinterest" });
    const dec = await g.decisions.create("Use Stripe", { outcome_entity: "tool:stripe", status: "active" });
    expect([pref.id, kept].sort()).toEqual(first.preferences.map((p) => p.id).sort());
    expect(dec.id).toBe(first.decisions[0]!.id);
    const second = await g.insert.text("Use Adyen.", { source_id: "note", replace_source: true, facts: ADYEN });
    const reason = "only older versions of source note stated it";
    expect(second.warnings.map((w) => w.message)).toEqual([`preference ${kept} was retired: ${reason}`]);
    expect((await g.preferences.get(pref.id))!.is_current).toBe(true);
    expect((await g.decisions.get(dec.id))!.status).toBe("active");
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

  it.each(["a\x00b", "a\ud800b"])(
    "refuses an evidence quote with NUL or a lone surrogate before any write",
    async (quote) => {
      const g = open();
      const relation = { ...FACTS.relations![0]!, evidence: [{ quote }] };
      const facts = { ...FACTS, relations: [relation] } as FactsInput;
      for (const call of [
        () => g.insert.text(TEXT, { source_id: "doc1", facts }),
        () => g.insert.facts(facts, { source_id: "doc2" }),
      ]) {
        const error = await call().catch((exc: unknown) => exc);
        expect(error).toBeInstanceOf(ValidationError);
        expect((error as ValidationError).message).toBe(NUL_QUOTE_MESSAGE);
        expect((error as ValidationError).code).toBe("invalid_argument");
      }
      expect((await g.entities.list()).items).toEqual([]);
      expect((await g.relations.list()).items).toEqual([]);
    },
  );

  it("drops a quote the text does not hold with a warning and keeps the relation", async () => {
    const g = open();
    const madeUp = { quote: INVENTED, start_offset: 5000, end_offset: 5063 };
    const facts = withEvidence(madeUp, { ...madeUp, source_id: "other" });
    const message = `quote '${INVENTED}' is not in the text of source 'doc1'; the relation was stored without it`;
    for (let i = 0; i < 2; i++) {
      const result = await g.insert.text(TEXT, { source_id: "doc1", facts });
      expect(result.warnings.map((w) => [w.code, w.source_id, w.message])).toEqual([
        ["quote_not_in_source", "doc1", message],
      ]);
      expect(result.relations).toHaveLength(1);
      expect(await located(g, result.relations[0]!.id)).toEqual([
        ["doc1", null, null, null, null],
        ["other", INVENTED, null, 5000, 5063],
      ]);
    }
    const given = await g.insert.facts(withEvidence({ quote: INVENTED }), { source_id: "doc2" });
    expect(given.warnings).toEqual([]);
    expect(await located(g, given.relations[0]!.id)).toContainEqual(["doc2", INVENTED, null, null, null]);
  });

  it.each([
    [TEXT, "ann lee  LEADS\nthe payments TEAM", null, QUOTE, 0],
    [TEXT, QUOTE, 40, QUOTE, 0],
    [repeated, "Bob Diaz joined Payments", 30, null, 33],
    [repeated, "Bob Diaz joined Payments", null, null, 0],
    ["\u{1F680} Ann Lee leads the Payments team.", QUOTE, null, QUOTE, 2],
    ["Ann Lee lives on Hauptstra\u00dfe in Berlin.", "HAUPTSTRASSE", null, "Hauptstra\u00dfe", 17],
  ] as const)(
    "stores a quote the text holds in its wording at its offsets: %s / %s",
    async (text, quote, start, found, at) => {
      const g = open();
      const result = await g.insert.text(text, {
        source_id: "doc1",
        facts: withEvidence({ quote, start_offset: start }),
      });
      expect(result.warnings).toEqual([]);
      const [[, stored, chunk, begin, end]] = (await located(g, result.relations[0]!.id)) as [Located];
      expect(stored).toBe(found ?? quote);
      expect(Array.from(text).slice(begin!, end!).join("")).toBe(stored);
      expect([begin, chunk]).toEqual([at, ids.chunkId(result.source_version!, 0)]);
    },
  );

  it.each([
    [58, 33],
    [20, 0],
  ])("takes the repeat ending nearest a lone end_offset %i", async (end, at) => {
    const g = open();
    const facts = withEvidence({ quote: "bob diaz joined payments", end_offset: end });
    const result = await g.insert.text(repeated, { source_id: "doc1", facts });
    expect(result.warnings).toEqual([]);
    const [[, stored, , begin, stop]] = (await located(g, result.relations[0]!.id)) as [Located];
    expect([stored, begin, stop]).toEqual(["Bob Diaz joined Payments", at, at + 24]);
  });

  it("gives a quote the chunk that holds it and none when it spans two", async () => {
    const g = open();
    const text = "# Team\nAnn Lee leads Payments.\n\n# Hires\nBob Diaz joined Payments.\n";
    const later = "Bob Diaz joined Payments";
    const across = "Ann Lee leads Payments.\n\n# Hires";
    const facts = withEvidence({ quote: later }, { quote: across });
    const result = await g.insert.text(text, { source_id: "doc1", facts, chunking: "markdown" });
    expect(await located(g, result.relations[0]!.id)).toEqual([
      ["doc1", across, null, 7, 39],
      ["doc1", later, ids.chunkId(result.source_version!, 1), 40, 64],
    ]);
  });

  it.each([false, true])(
    "gives a quote a chunk of the version stored at a custom chunk size (extracted: %s)",
    async (extracted) => {
      const quote = "Bob Diaz joined Payments";
      const quoting = { extract: async () => withEvidence({ source_id: "doc1", quote }) as never };
      const g = extracted ? open({ extractor: quoting }) : open();
      const text = `${"The team met again. ".repeat(40)}${quote}.`;
      const facts = extracted ? undefined : withEvidence({ quote });
      const result = await g.insert.text(text, { source_id: "doc1", facts, chunk_size: 32 });
      const sv = result.source_version!;
      const rows = await g.store.childNodes(g.namespace, "SourceVersion", sv, "HAS_CHUNK", "Chunk");
      rows.sort((a, b) => Number(a.index) - Number(b.index));
      const holding = rows.filter((row) => String(row.text).includes(quote)).map((row) => row.id);
      expect((await located(g, result.relations[0]!.id))[0]![2]).toBe(holding[0]);
      expect(holding[0]).not.toBe(ids.chunkId(sv, 0));
    },
  );

  it("reports a quote the text does not hold from sync", async () => {
    const quoting = withEvidence({ source_id: "notes.md", quote: INVENTED });
    const g = open({ extractor: { extract: async () => quoting as never } });
    const synced = await g.insert.sync({ "notes.md": TEXT });
    expect(synced.warnings.map((w) => [w.code, w.source_id])).toEqual([["quote_not_in_source", "notes.md"]]);
  });

  it("refuses a NUL quote on a relation created by hand but keeps a control character", async () => {
    const g = open();
    await g.insert.facts({ entities: FACTS.entities });
    const error = await g.relations
      .create("person:ann-lee", "LEADS", "team:payments", { evidence: [{ source_id: "s", quote: "a\x00b" }] })
      .catch((exc: unknown) => exc);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).message).toBe(NUL_QUOTE_MESSAGE);
    const kept = await g.relations.create("person:ann-lee", "LEADS", "team:payments", {
      evidence: [{ source_id: "s", quote: "a\x07b" }],
    });
    expect((await g.relations.evidence(kept.id)).items.map((ev) => ev.quote)).toEqual(["a\x07b"]);
  });
});

it("reports a quote the text does not hold from the MCP insert_text tool", async () => {
  const uri = tempKuzu("sg-withfacts-quote-");
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: "withfacts-quote" });
  try {
    const facts = withEvidence({ quote: INVENTED });
    const { result, isError } = await callTool("insert_text", { text: TEXT, source_id: "doc1", facts });
    expect(isError).toBe(false);
    expect((result as { warnings: Array<{ code: string }> }).warnings.map((w) => w.code)).toEqual([
      "quote_not_in_source",
    ]);
  } finally {
    await close();
  }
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
    const refused = await callTool("insert_text", { text: TEXT, source_id: "doc1", facts: FACTS, restate: false });
    expect([refused.isError, (refused.result as { error: string }).error]).toEqual([
      true,
      "restate needs replace_source and facts: it finishes a version written over several insert.text calls",
    ]);
  } finally {
    await close();
  }
});
