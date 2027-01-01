import { expect, it } from "vitest";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

type Row = [string, string, string];

const utc = (year: number, month = 1) => new Date(Date.UTC(year, month - 1, 1));

/**
 * Build facts with one Thing per name and one relation per row.
 *
 * @param rows (Row[]): each relation as [from name, type, to name].
 * @return (object): the facts.
 */
function facts(rows: Row[]) {
  const names = [...new Set(rows.flatMap(([a, , b]) => [a, b]))].sort();
  return {
    entities: names.map((name) => ({ type: "Thing", name })),
    relations: rows.map(([a, type, b]) => ({ from_entity: `thing:${a}`, type, to_entity: `thing:${b}` })),
  };
}

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "restated");

  it("1605 brings back a fact a source states again over another source's rival", async () => {
    const schema = { relations: [{ type: "WORKS_AT", from: { max_count: 1 } }] };
    const g = open({ schema, contradiction: "supersede" });
    const names = ["Globex", "Initech"];
    const entities = [{ type: "Person", name: "Ann" }, ...names.map((name) => ({ type: "Company", name }))];
    const stated = (company: string, stance: string, weight: number | null) => ({
      entities,
      relations: [
        {
          from_entity: "person:ann",
          type: "WORKS_AT",
          to_entity: `company:${company}`,
          properties: weight === null ? {} : { weight },
        },
      ],
      preferences: [
        { subject_entity: "person:ann", stance, key: "vendor", value_entity: "company:globex", strength: weight },
      ],
    });
    const seen: string[][] = [];
    for (const [source_id, text, given] of [
      ["hr", "list", stated("globex", "disinterest", 0.5)],
      ["note", "v1", stated("initech", "preference", null)],
      ["note", "v2", stated("globex", "disinterest", 0.9)],
      ["note", "v3", stated("initech", "preference", null)],
      ["log", "entry", stated("globex", "disinterest", null)],
    ] as const) {
      await g.insert.text(text, { source_id, facts: given as never, replace_source: true });
      const relations = (await g.relations.list()).items.map((r) => r.to_entity);
      seen.push([...relations, ...(await g.preferences.list()).items.map((p) => p.stance)]);
    }
    const [globex, initech] = [
      ["company:globex", "disinterest"],
      ["company:initech", "preference"],
    ];
    expect(seen).toEqual([globex, initech, globex, initech, ["company:initech", "disinterest"]]);
  });

  it("1605 starts a returned fact again when its stored start is too early", async () => {
    const schema = { relations: [{ type: "CALLS", from: { max_count: 1 } }] };
    const cases: Record<string, string[]> = {
      "other:bob note:cy note: note:bob note:cy third:cy note:bob": ["thing:bob"],
      "note:bob@2020 note:cy third:cy note:bob": ["thing:bob"],
      "note:bob@2020 note:cy note:bob": ["thing:bob"],
      "note:bob note:cy late:bob": ["thing:cy"],
    };
    const seen: Record<string, string[]> = {};
    for (const steps of Object.keys(cases)) {
      const g = open({ schema, contradiction: "supersede" });
      for (const [i, step] of steps.split(" ").entries()) {
        const [source_id, rest] = step.split(":") as [string, string];
        const [name, year] = rest.split("@") as [string, string | undefined];
        const given = facts(name ? [["ann", "CALLS", name]] : []);
        const event_time = year ? utc(Number(year)) : null;
        await g.insert.text(`text ${i}`, { source_id, facts: given, event_time, replace_source: true });
      }
      seen[steps] = (await g.relations.list()).items.map((r) => r.to_entity);
    }
    expect(seen).toEqual(cases);
  });
  it("returns the source count of a replaced source that was retired and came back", async () => {
    const g = open();
    const source = { source_id: "crm", facts: facts([["ann", "KNOWS", "bob"]]) };
    await g.insert.text("Ann knows Bob.", source);
    await g.sources.retire("crm");
    await g.insert.text("Ann knows Bob.", source);
    const relations = source.facts.relations.map((r) => ({ ...r, properties: { since: "May" } }));
    const changed = { source_id: "crm", facts: { ...source.facts, relations }, replace_source: true };
    const result = await g.insert.text("Ann knows Bob.", changed);
    expect(result.relations.map((r) => r.source_count)).toEqual([1]);
    expect((await g.relations.list()).items.map((r) => r.source_count)).toEqual([1]);
  });
}

await forEachStore("restated source", suite);
