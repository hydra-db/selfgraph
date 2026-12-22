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
}

await forEachStore("restated source", suite);
