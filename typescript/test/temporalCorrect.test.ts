import { expect, it, vi } from "vitest";
import { type EvidenceInput, ids, ValidationError } from "../src/index.js";
import { L_SCHEDULE } from "../src/labels.js";
import { missingEntity } from "../src/ops.js";
import { asRead, forEachStore, type StoreSpec, worksAt } from "./helpers.js";
import {
  ACME,
  annAt,
  at,
  currentIds,
  employer,
  employerLines,
  employers,
  GLOBEX,
  insert,
  instant,
  note,
  PARALLEL_ARRIVALS,
  PEOPLE,
  restatesEarlier,
  retirements,
  SPEC,
  temporalGraphs,
} from "./temporal.js";

function suite(spec: StoreSpec): void {
  const { open, cappedGraph, graph } = temporalGraphs(spec);

  it("an insert that moves a fact reports what it stored", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2020)]);
    await insert(g, [annAt("globex", 2022)]);
    const result = await insert(g, [annAt("acme", 2020), annAt("globex", 2019)]);
    const stored = [(await g.relations.versions(ACME))[0]!, (await g.relations.versions(GLOBEX))[0]!];
    expect(asRead(result.relations)).toEqual(stored);
    expect(stored.map((r) => [r.is_current, r.invalidated_by])).toEqual([
      [true, null],
      [false, ACME],
    ]);
  });

  it("a later displacement at one end keeps a parallel relation's earlier retirement", async () => {
    for (const how of ["insert", "create"] as const) {
      const g = await cappedGraph(2, 1);
      for (const [rid, company, month] of [
        ["old", "initech", 0],
        ["new", "initech", 1],
        ["other", "acme", 11],
      ] as const) {
        const when = new Date(Date.UTC(2020, month, 15));
        if (how === "insert") {
          await insert(g, [{ id: `relation:${rid}`, ...annAt(company), event_time: when.toISOString() }]);
        } else {
          await g.relations.create("person:ann", "WORKS_AT", `company:${company}`, {
            id: `relation:${rid}`,
            event_time: when,
          });
        }
      }
      const [old] = await g.relations.versions("relation:old");
      expect([how, old!.is_current, old!.invalidated_by, old!.invalidated_at]).toEqual([
        how,
        false,
        "relation:new",
        new Date(Date.UTC(2020, 1, 15)),
      ]);
      const valid = await g.retrieve("Ann", { as_of: new Date(Date.UTC(2020, 2, 1)) });
      expect(valid.subgraph.relations.map((r) => r.id)).toEqual(["relation:new"]);
    }
  });

  it("parallel relations retire at the earliest end whatever the arrival order", async () => {
    for (const [name, [fromMax, toMax, facts]] of Object.entries(PARALLEL_ARRIVALS)) {
      const rels = facts.map(([rid, person, company, month]) => ({
        id: `relation:${rid}`,
        ...worksAt(`person:${person}`, `company:${company}`),
        event_time: new Date(Date.UTC(2020, month - 1, 15)).toISOString(),
      }));
      const arrived = await cappedGraph(fromMax, toMax);
      for (const rel of rels) await insert(arrived, [rel]);
      const batch = await cappedGraph(fromMax, toMax);
      await insert(batch, rels);
      expect([name, await retirements(arrived)]).toEqual([name, await retirements(batch)]);
    }
  });

  for (const how of ["insert", "update"] as const) {
    for (const start of [2022, 2020]) {
      it(`moving the superseding fact later by ${how} keeps the retirement it caused (start ${start})`, async () => {
        const g = await graph("supersede");
        await insert(g, [annAt("acme", 2020)]);
        await insert(g, [annAt("globex", start)]);
        if (how === "insert") await insert(g, [annAt("globex", 2025)]);
        else await g.relations.update(GLOBEX, { event_time: at(2025) });
        expect((await g.relations.get(GLOBEX))?.is_current).toBe(true);
        const versions = await g.relations.versions(ACME);
        expect(versions.map((v) => [v.is_current, v.invalidated_by, v.invalidated_at])).toEqual([
          [false, GLOBEX, at(start)],
        ]);
        const valid = async (when: Date) =>
          (await g.retrieve("Ann", { as_of: when })).subgraph.relations.map((r) => r.id);
        expect([await valid(at(2021)), await valid(at(2023)), await valid(at(2026))]).toEqual([
          [start > 2020 ? ACME : GLOBEX],
          [GLOBEX],
          [GLOBEX],
        ]);
      });
    }
  }

  for (const how of ["insert", "update"] as const) {
    it(`moving a fact later by ${how} keeps older facts until max_count newer ones have started`, async () => {
      const relations = [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 2 } }];
      const g = open({ schema: { ...SPEC, relations }, contradiction: "supersede" });
      await g.insert.facts({ entities: PEOPLE });
      const initech = ids.relationId("person:ann", "WORKS_AT", "company:initech");
      await insert(g, [annAt("acme", 2014)]);
      await insert(g, [annAt("globex", 2015)]);
      if (how === "insert") await insert(g, [annAt("globex", 2018)]);
      else await g.relations.update(GLOBEX, { event_time: at(2018) });
      await insert(g, [annAt("initech", 2018)]);
      const versions = await g.relations.versions(ACME);
      expect(versions.map((v) => [v.is_current, v.invalidated_at])).toEqual([[false, at(2018)]]);
      const valid = async (when: Date) =>
        (await g.retrieve("Ann", { as_of: when })).subgraph.relations.map((r) => r.id).sort();
      expect([await valid(at(2016)), await valid(at(2019))]).toEqual([[ACME, GLOBEX].sort(), [GLOBEX, initech].sort()]);
    });
  }

  for (const howMove of ["insert", "update"] as const) {
    for (const howFact of ["insert", "update"] as const) {
      it(`fact inside earlier stretch of moved relation is retired at arrival (move ${howMove}, fact ${howFact})`, async () => {
        const g = open({ schema: SPEC, contradiction: "supersede" });
        await g.insert.facts({ entities: PEOPLE });
        await insert(g, [annAt("acme", 2012)]);
        if (howMove === "insert") await insert(g, [annAt("acme", 2016)]);
        else await g.relations.update(ACME, { event_time: at(2016) });
        if (howFact === "insert") await insert(g, [annAt("globex", 2014)]);
        else await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2014) });
        const [globex] = await g.relations.versions(GLOBEX);
        expect([globex!.is_current, globex!.invalidated_by, globex!.invalidated_at]).toEqual([false, ACME, at(2014)]);
        const valid = async (year: number) =>
          (await g.retrieve("Ann", { as_of: at(year) })).subgraph.relations.map((r) => r.id);
        expect([await valid(2013), await valid(2015), await valid(2017)]).toEqual([[ACME], [ACME], [ACME]]);
      });
    }
  }

  it("fact dated before multiple higher ranked relations retires at earliest max_count valid", async () => {
    const relations = [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 2 } }];
    const g = open({ schema: { ...SPEC, relations }, contradiction: "supersede" });
    const companies = Array.from({ length: 5 }, (_, i) => ({ type: "Company", name: `Co${i}` }));
    await g.insert.facts({ entities: [...PEOPLE, ...companies] });
    const co = Array.from({ length: 5 }, (_, i) => ids.relationId("person:ann", "WORKS_AT", `company:co${i}`));
    await g.relations.create("person:ann", "WORKS_AT", "company:co0", { event_time: at(2016) });
    await g.insert.facts({
      relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:co1", event_time: at(2017) }],
    });
    await g.insert.facts({
      relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:co2", event_time: at(2013) }],
    });
    await g.relations.create("person:ann", "WORKS_AT", "company:co3", { event_time: at(2015) });
    await g.relations.update(co[1]!, { set_properties: { p: 1 } });
    await g.insert.facts({
      relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:co2", event_time: at(2019) }],
    });
    await g.relations.create("person:ann", "WORKS_AT", "company:co4", { event_time: at(2012) });
    const [co4] = await g.relations.versions(co[4]!);
    expect([co4!.is_current, co4!.invalidated_at]).toEqual([false, at(2015)]);
    const res = await g.retrieve("Ann", { as_of: new Date(Date.UTC(2015, 6, 1)) });
    expect(res.subgraph.relations.map((r) => r.id).sort()).toEqual([co[2]!, co[3]!].sort());
  });

  it("a source restating an earlier relation brings it back under supersede", () =>
    restatesEarlier(open({ contradiction: "supersede" })));

  it("a source restating an earlier capped relation brings it back under supersede", () =>
    restatesEarlier(open({ contradiction: "supersede", schema: SPEC })));

  for (const schema of [undefined, SPEC])
    it(`a source restating a relation before its retirement leaves it retired (schema ${!!schema})`, async () => {
      const g = open({ contradiction: "supersede", ...(schema ? { schema } : {}) });
      await note(g, "acme", 0, new Date(Date.UTC(2020, 0, 1)));
      await note(g, "globex", 1, new Date(Date.UTC(2020, 5, 1)));
      const res = await note(g, "acme", 2, new Date(Date.UTC(2019, 0, 1)));
      expect(res.relations.map((r) => [r.id, r.is_current])).toEqual([[ACME, false]]);
      expect(await currentIds(g)).toEqual([GLOBEX]);
    });

  it("a replaced source brings back only the displaced relations it states", async () => {
    let g = open({ contradiction: "supersede", schema: SPEC });
    await note(g, "acme", 0, new Date(Date.UTC(2020, 2, 1)));
    const res = await note(g, "globex", 1, at(2020));
    expect(res.relations.map((r) => [r.id, r.is_current])).toEqual([[GLOBEX, false]]);
    expect(await currentIds(g)).toEqual([ACME]);

    g = open({ contradiction: "supersede", schema: SPEC });
    await note(g, "acme", 0);
    await note(g, "globex", 1);
    await note(g, null, 2);
    expect(await currentIds(g)).toEqual([]);
  });

  it("a removed source settles under the call schema and mode", async () => {
    const acme = employer("Acme", 2020);
    const cases = [
      [null, { schema: SPEC }, [ACME]],
      [SPEC, { contradiction: "warn" as const }, []],
    ] as const;
    for (const [schema, options, expected] of cases) {
      const g = open({ contradiction: "supersede", schema, extractor: employerLines });
      await g.insert.sync({ "acme.md": acme, "globex.md": employer("Globex", 2022) }, { schema: SPEC });
      expect(await currentIds(g)).toEqual([GLOBEX]);
      await g.insert.sync({ "acme.md": acme }, { remove_missing: true, ...options });
      expect(await currentIds(g)).toEqual(expected);
    }
  });

  it("a removed source brings back the relation another source still states", async () => {
    let g = open({ contradiction: "supersede", schema: SPEC, extractor: employerLines });
    await g.insert.sync(
      { "acme.md": employer("Acme", 2020), "globex.md": employer("Globex", 2022) },
      { remove_missing: true },
    );
    expect(await currentIds(g)).toEqual([GLOBEX]);
    const res = await g.insert.sync({ "acme.md": employer("Acme", 2020) }, { remove_missing: true });
    expect(res.sources.map((s) => [s.source_id, s.status])).toEqual([
      ["acme.md", "unchanged"],
      ["globex.md", "removed"],
    ]);
    expect(await currentIds(g)).toEqual([ACME]);

    g = open({ contradiction: "supersede", schema: SPEC, extractor: employerLines });
    await g.insert.sync({ "note.md": employer("Acme", 2020) }, { remove_missing: true });
    await g.insert.sync({ "note.md": employer("Globex", 2022) }, { remove_missing: true });
    await g.insert.sync({}, { remove_missing: true });
    expect(await currentIds(g)).toEqual([]);
  });

  it("a removed source restores the displaced relation after the removed one ends", async () => {
    const g = open({ contradiction: "supersede", schema: SPEC, extractor: employerLines });
    const acme = employer("Acme", 2020);
    await g.insert.sync({ "acme.md": acme, "globex.md": employer("Globex", 2022) }, { remove_missing: true });
    await g.insert.sync({ "acme.md": acme }, { remove_missing: true });
    expect(await currentIds(g)).toEqual([ACME]);
    const employers = await g.neighbors("person:ann", { types: ["WORKS_AT"], direction: "out", as_of: "2023-06-01" });
    expect(employers.neighbors.map((n) => n.entity.id)).toEqual(["company:globex"]);
    const [ended] = await g.relations.versions(GLOBEX);
    expect((await g.relations.get(ACME))!.event_time).toEqual(ended!.invalidated_at);
  });

  it.each([
    {
      name: "together",
      years: { Globex: 2015, Acme: 2021, Initech: 2023 },
      removals: [["Acme", "Initech"]],
      employers: [
        ["2022-06-01", "acme"],
        [undefined, "globex"],
      ],
    },
    {
      name: "one by one",
      years: { Acme: 2017, Globex: 2019, Initech: 2020 },
      removals: [["Globex"], ["Initech"]],
      employers: [
        ["2019-06-01", "globex"],
        ["2021-06-01", "initech"],
        [undefined, "acme"],
      ],
    },
  ])(
    "removed sources restore the displaced relation after every removed one ends ($name)",
    async ({ years, removals, employers }) => {
      const g = open({ contradiction: "supersede", schema: SPEC, extractor: employerLines });
      const files: Record<string, string> = {};
      for (const [company, year] of Object.entries(years)) {
        files[`${company.toLowerCase()}.md`] = employer(company, year);
        await g.insert.sync({ ...files });
      }
      for (const gone of removals) {
        for (const company of gone) delete files[`${company.toLowerCase()}.md`];
        await g.insert.sync({ ...files }, { remove_missing: true });
      }
      for (const [asOf, company] of employers) {
        const found = await g.neighbors("person:ann", { types: ["WORKS_AT"], direction: "out", as_of: asOf });
        expect(found.neighbors.map((n) => n.entity.id)).toEqual([`company:${company}`]);
      }
    },
  );

  it("a source edit brings back the relation another source still states", async () => {
    const g = open({ contradiction: "supersede", schema: SPEC });
    await g.insert.text("Ann works at Acme.", {
      source_id: "acme",
      facts: { entities: PEOPLE, relations: [annAt("acme", 2020)] },
    });
    await note(g, "globex", 0);
    expect(await currentIds(g)).toEqual([GLOBEX]);
    await note(g, null, 1);
    expect(await currentIds(g)).toEqual([ACME]);
  });

  it("reads entity property edits as of a time and known at a time", async () => {
    const g = open();
    const ann = (title: string) => ({ entities: [{ type: "Person", name: "Ann", properties: { title } }] });
    await g.insert.facts(ann("Engineer"));
    const first = await instant();
    await g.entities.update("person:ann", { properties: { title: "CTO" } });
    const second = await instant();
    await g.insert.facts(ann("CEO"));
    const third = await instant();
    await g.maintenance.migrateAttributes("Person", "rename", { from_key: "title", to_key: "role", dry_run: false });
    await g.maintenance.decay({ dry_run: false });
    await g.maintenance.renameType("Person", "Human", { dry_run: false });
    const props = async (at: { as_of?: Date; known_at?: Date } = {}) => {
      const result = await g.retrieve("Ann", at);
      expect(result.seeds[0]!.entity!.properties).toEqual(result.subgraph.entities[0]!.properties);
      return result.subgraph.entities[0]!.properties;
    };
    expect(await props({ as_of: first })).toEqual({ title: "Engineer" });
    expect(await props({ as_of: second })).toEqual({ title: "CTO" });
    expect((await g.retrieve("Ann", { as_of: second })).context).toContain("Ann [Human] {title=CTO}");
    expect(await props({ as_of: third })).toEqual({ title: "CEO" });
    expect(await props()).toEqual({ role: "CEO" });
    expect(await props({ as_of: third, known_at: first })).toEqual({ title: "Engineer" });
    expect((await g.neighbors("human:ann", { as_of: first })).start.properties).toEqual({ title: "Engineer" });
    expect((await g.search("Ann", { as_of: second })).hits[0]!.entity!.properties).toEqual({ title: "CTO" });
  });

  it("reads entity property edits on checkAnswerable as of and known at a time", async () => {
    const g = open();
    await g.insert.facts({ entities: [{ type: "Person", name: "Ann", properties: { title: "Engineer" } }] });
    const first = await instant();
    await g.entities.update("person:ann", { properties: { salary: 100 }, remove_properties: ["title"] });
    const second = await instant();
    await g.maintenance.migrateAttributes("Person", "rename", {
      from_key: "salary",
      to_key: "compensation",
      dry_run: false,
    });
    const judge = async (question: string, at: { as_of?: Date; known_at?: Date } = {}) => {
      const report = await g.checkAnswerable(question, at);
      return [report.verdict, report.missing] as const;
    };
    expect(await judge("what is Ann's title", { as_of: first })).toEqual(["answerable", []]);
    expect(await judge("what is Ann's salary", { as_of: first })).toEqual(["partial", ["salary"]]);
    expect(await judge("what is Ann's title", { known_at: first })).toEqual(["answerable", []]);
    expect(await judge("what is Ann's salary", { known_at: first })).toEqual(["partial", ["salary"]]);
    expect(await judge("what is Ann's title", { as_of: second, known_at: first })).toEqual(["answerable", []]);
    expect(await judge("what is Ann's salary", { as_of: second, known_at: first })).toEqual(["partial", ["salary"]]);
    expect(await judge("what is Ann's salary", { as_of: second })).toEqual(["answerable", []]);
    expect(await judge("what is Ann's title", { as_of: second })).toEqual(["partial", ["title"]]);
    expect(await judge("what is Ann's compensation", { as_of: second })).toEqual(["partial", ["compensation"]]);
    expect(await judge("what is Ann's compensation")).toEqual(["answerable", []]);
    expect(await judge("what is Ann's salary")).toEqual(["partial", ["salary"]]);
  });

  it("takes as_of and known_at on point reads like retrieve", async () => {
    const g = open();
    await g.insert.facts({ entities: [{ type: "Person", name: "Ann", properties: { title: "Engineer" } }] });
    const first = await instant();
    await g.entities.update("person:ann", { properties: { title: "CTO" } });
    const second = await instant();
    await g.entities.create("Zed", "Person");
    await g.entities.create("Acme", "Company");
    const rel = await g.relations.create("person:zed", "KNOWS", "company:acme", { event_time: at(2020) });
    const pref = await g.preferences.create("person:ann", "likes", "company:acme", { event_time: at(2022) });
    const zed = await g.decisions.create("Hire", {
      actor_entity: "person:zed",
      outcome_entity: "company:acme",
      event_time: at(2020),
    });
    const ann = await g.decisions.create("Join", { actor_entity: "person:ann", event_time: at(2020) });

    expect((await g.entities.get("person:ann", { as_of: first }))!.properties).toEqual({ title: "Engineer" });
    expect((await g.entities.get("person:ann", { as_of: second }))!.properties).toEqual({ title: "CTO" });
    expect((await g.entities.get("person:ann", { known_at: first }))!.properties).toEqual({ title: "Engineer" });
    expect(await g.entities.get("person:ann", { as_of: at(2021) })).not.toBeNull();
    expect((await g.entities.get("person:ann", { as_of: at(2023) }))!.properties).toEqual({ title: "Engineer" });
    expect((await g.entities.get("person:zed", { as_of: at(2021) }))!.id).toBe("person:zed");
    expect(await g.entities.get("person:zed", { as_of: at(2019) })).toBeNull();
    expect(await g.relations.get(rel.id, { as_of: at(2019) })).toBeNull();
    expect((await g.relations.get(rel.id, { as_of: at(2021) }))!.id).toBe(rel.id);
    expect(await g.relations.get(rel.id, { known_at: first })).toBeNull();
    expect(await g.preferences.get(pref.id, { as_of: at(2021) })).toBeNull();
    expect((await g.preferences.get(pref.id, { as_of: at(2023) }))!.id).toBe(pref.id);
    expect((await g.decisions.get(zed.id, { as_of: at(2021) }))!.id).toBe(zed.id);
    expect(await g.decisions.get(zed.id, { as_of: at(2019) })).toBeNull();
    expect((await g.decisions.get(ann.id, { as_of: at(2021) }))!.id).toBe(ann.id);
    expect((await g.decisions.get(ann.id, { as_of: at(2023) }))!.id).toBe(ann.id);
    expect((await g.decisions.get(ann.id))!.id).toBe(ann.id);
    await expect(g.entities.get("person:ann", { as_of: "yesterday" })).rejects.toThrow(/invalid as_of/);
    await expect(g.entities.get("person:ann", { valid_from: "2020" } as never)).rejects.toThrow(
      "unknown option 'valid_from' for entities.get (valid options: as_of, known_at)",
    );
  });

  it("a decision reads with the status stored at known_at", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    const hire = { decisions: [{ title: "Hire", actor_entity: "person:ann", status: "active" as const }] };
    const [dec] = (await g.insert.facts(hire, { source_id: "note" })).decisions;
    const times = [await instant()];
    await g.sources.retire("note");
    times.push(await instant());
    await g.decisions.update(dec!.id, { status: "completed" });
    times.push(await instant());
    await g.decisions.update(dec!.id, { status: "reversed" });
    const history = (await g.decisions.get(dec!.id))!.status_history;
    expect(history.map((c) => c.status)).toEqual(["active", "reversed", "completed"]);
    const held = await Promise.all(times.map((t) => g.decisions.get(dec!.id, { known_at: t })));
    expect(held.map((d) => d!.status)).toEqual(["active", "reversed", "completed"]);
    expect((await g.decisions.get(dec!.id, { as_of: times[0] }))!.status).toBe("active");
    const old = await g.retrieve("Ann Hire", { known_at: times[0] });
    expect(old.subgraph.decisions.map((d) => [d.id, d.status])).toEqual([[dec!.id, "active"]]);
    expect(old.context).not.toContain("[reversed]");
    expect((await g.retrieve("Ann Hire", { known_at: times[1] })).context).toContain("[reversed]");
  });

  it("reads an entity or decision without times without the scheduled versions", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.create("Acme", "Company");
    const rel = await g.relations.create("person:ann", "KNOWS", "company:acme", { event_time: at(2090) });
    const trace = await g.decisions.create("Join", { actor_entity: "person:ann" });
    const getNode = vi.spyOn(g.store, "getNode");
    const scheduleReads = () => getNode.mock.calls.filter(([, label]) => label === L_SCHEDULE).length;
    expect((await g.entities.get("person:ann"))!.id).toBe("person:ann");
    expect((await g.decisions.get(trace.id))!.id).toBe(trace.id);
    expect(scheduleReads()).toBe(0);
    expect(await g.relations.get(rel.id)).toBeNull();
    expect(scheduleReads()).toBe(1);
    getNode.mockRestore();
  });

  it("does not suggest an entity's own id when it was not visible at a time", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.create("Anne", "Person");
    expect(await g.entities.get("person:ann", { as_of: at(2000) })).toBeNull();
    expect((await missingEntity(g.store, g.namespace, "person:ann")).message).toMatch(
      /; did you mean 'person:anne'\?$/,
    );
    expect((await missingEntity(g.store, g.namespace, "person:anne")).message).toMatch(
      /; did you mean 'person:ann'\?$/,
    );
  });

  it("rejects an invalid as_of and a closed graph", async () => {
    const g = await graph();
    await expect(g.retrieve("Ann", { as_of: 5 as never })).rejects.toThrow("as_of must be a datetime, got number");
    await expect(g.retrieve("Ann", { as_of: "2024-01-01T00:00:00" })).resolves.toBeTruthy();
    await expect(g.retrieve("Ann", { as_of: "yesterday" })).rejects.toThrow(/invalid as_of/);
    await expect(g.retrieve("Ann", { as_of: "2024-01-01T00:00:00Z" })).resolves.toBeTruthy();
    await g.close();
    await expect(g.retrieve("Ann", { as_of: new Date() })).rejects.toMatchObject({ code: "graph_closed" });
    await expect(g.retrieve("Ann", { as_of: "nope" })).rejects.toThrow(ValidationError);
  });

  it("correct moves a start and retires the rival from the new time", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2020)]);
    await insert(g, [annAt("globex", 2022)]);
    const before = await instant();
    const fixed = await g.relations.correct(GLOBEX, { event_time: "2025-01-01" });
    expect([fixed.relation.event_time, fixed.relation.is_current, fixed.changed]).toEqual([at(2025), true, [ACME]]);
    expect(fixed.relation.corrections.map((c) => [c.event_time, c.at > before])).toEqual([[at(2022), true]]);
    expect([await employers(g, "2021-06-01"), await employers(g, "2023-06-01")]).toEqual([
      ["company:acme"],
      ["company:acme"],
    ]);
    expect(await employers(g, "2026-06-01")).toEqual(["company:globex"]);
    expect(await employers(g, "2023-06-01", before)).toEqual(["company:globex"]);
    expect(await g.relations.versions(GLOBEX)).toHaveLength(1);
    const back = await g.relations.correct(GLOBEX, { event_time: "2022-01-01" });
    expect([back.changed, back.relation.corrections.length]).toEqual([[ACME], 2]);
    expect(await employers(g, "2023-06-01")).toEqual(["company:globex"]);
    const early = await g.relations.correct(GLOBEX, { event_time: "2019-01-01" });
    expect([[...early.changed].sort(), early.relation.is_current]).toEqual([[ACME, GLOBEX].sort(), false]);
    expect([await employers(g, "2019-06-01"), await employers(g, "2021-06-01")]).toEqual([
      ["company:globex"],
      ["company:acme"],
    ]);
    expect((await g.relations.get(ACME))!.is_current).toBe(true);
  });

  it("end retires a relation with no successor and reads after the end skip it", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2020)]);
    const ended = await g.relations.end(ACME, { at: "2022-01-01" });
    expect([ended.revision, ended.is_current, ended.invalidated_at, ended.invalidated_by]).toEqual([
      1,
      false,
      at(2022),
      null,
    ]);
    const asOf = async (year: number) =>
      (await g.relations.list({ as_of: `${year}-06-01` })).items.map((r) => r.to_entity);
    expect([await asOf(2021), await asOf(2023)]).toEqual([["company:acme"], []]);
    for (const [start, rows] of [
      ["2021-01-01", ["company:acme"]],
      ["2023-01-01", []],
    ] as const) {
      const page = await g.relations.list({
        from_entity: "person:ann",
        valid_from: start,
        valid_to: `${start.slice(0, 4)}-12-31`,
      });
      expect(page.items.map((r) => r.to_entity)).toEqual(rows);
    }
    expect((await g.retrieve("where does Ann work", { as_of: "2023-06-01" })).subgraph.relations).toEqual([]);
    await insert(g, [annAt("globex", 2024)]);
    expect((await g.relations.get(GLOBEX))!.is_current).toBe(true);
    expect((await g.relations.versions(ACME)).map((v) => [v.revision, v.invalidated_at])).toEqual([[1, at(2022)]]);
    const [back] = (await insert(g, [annAt("acme", 2025)])).relations;
    expect([back!.revision, back!.is_current]).toEqual([2, true]);
    expect((await g.relations.versions(GLOBEX))[0]!.invalidated_by).toBe(ACME);
  });

  it("end needs a time after the start and a current relation", async () => {
    const g = await graph();
    await insert(g, [annAt("acme", 2020)]);
    const early = await g.relations.end(ACME, { at: "2020-01-01" }).catch((exc: unknown) => exc);
    expect([(early as ValidationError).field, (early as ValidationError).message]).toEqual([
      "at",
      `relation ${ACME} took effect at 2020-01-01T00:00:00Z, so it can only end after that`,
    ]);
    await g.relations.end(ACME, { at: "2021-01-01" });
    const again = await g.relations.end(ACME).catch((exc: unknown) => exc);
    expect([(again as ValidationError).code, (again as ValidationError).message]).toEqual([
      "relation_invalidated",
      `relation ${ACME} ended at 2021-01-01T00:00:00Z; create it again to reassert it`,
    ]);
    await insert(g, [annAt("globex", 2020)]);
    await g.relations.end(GLOBEX, { at: "2099-01-01" });
    expect(await currentIds(g)).toEqual([GLOBEX]);
    expect((await g.relations.list({ as_of: "2100-01-01" })).items).toEqual([]);
  });

  it("end records its evidence with the relation", async () => {
    const g = await graph();
    await insert(g, [annAt("acme", 2020)]);
    const bad = [{ quote: "left Acme" }] as unknown as EvidenceInput[];
    const errors = [];
    for (const write of [
      () => g.relations.update(ACME, { evidence: bad }),
      () => g.relations.end(ACME, { at: "2022-01-01", evidence: bad }),
    ]) {
      const exc = (await write().catch((e: unknown) => e)) as ValidationError;
      errors.push([exc.code, exc.field, exc.message]);
    }
    expect(errors[1]).toEqual(errors[0]);
    expect((await g.relations.get(ACME))!.is_current).toBe(true);
    const cv = { source_id: "doc:cv", quote: "left Acme in 2022" };
    const ended = await g.relations.end(ACME, { at: "2022-01-01", evidence: [cv] });
    expect([ended.invalidated_at, ended.source_count]).toEqual([at(2022), 1]);
    const evidence = (await g.relations.evidence(ACME)).items;
    expect(evidence.map((e) => [e.source_id, e.source_version, e.quote])).toEqual([
      ["doc:cv", "doc:cv:manual", cv.quote],
    ]);
  });

  it("unmerge keeps the end of a relation the merge moved", async () => {
    const g = await graph();
    const [rel] = (await insert(g, [worksAt("person:bob", "company:acme", 2020)])).relations;
    await g.relations.end(rel!.id, { at: "2099-01-01" });
    const [merge] = (await g.entities.merge("person:ann", "person:bob")).merges;
    await g.entities.unmerge(merge!.id);
    const [back] = await g.relations.versions(rel!.id);
    expect([back!.from_entity, back!.invalidated_at, back!.invalidated_by]).toEqual(["person:bob", at(2099), null]);
  });

  it("an insert that restates a corrected start keeps the correction", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2020)]);
    const state = async (start: string, source_id = "crm", properties = {}) => {
      const ends = { from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:globex" };
      return (await g.insert.facts({ relations: [{ ...ends, properties, event_time: start }] }, { source_id }))
        .relations[0]!;
    };
    await state("2022-01-01");
    await g.relations.correct(GLOBEX, { event_time: "2025-01-01" });
    const again = await state("2022-01-01");
    expect([again.revision, again.event_time, again.outcome]).toEqual([1, at(2025), "unchanged"]);
    expect((await state("2022-01-01", "hr")).source_count).toBe(2);
    const changed = await state("2022-01-01", "crm", { role: "cto" });
    expect([changed.revision, changed.event_time, changed.properties]).toEqual([2, at(2025), { role: "cto" }]);
    expect((await state("2022-01-01")).revision).toBe(2);
    const years = [];
    for (const year of [2021, 2023, 2026]) years.push(await employers(g, `${year}-06-01`));
    expect(years).toEqual([["company:acme"], ["company:acme"], ["company:globex"]]);
    expect((await state("2023-01-01")).event_time).toEqual(at(2023));
    expect(await employers(g, "2023-06-01")).toEqual(["company:globex"]);
    await g.relations.correct(GLOBEX, { event_time: "2024-01-01" });
    expect((await state("2023-01-01")).event_time).toEqual(at(2024));
    expect((await state("2022-01-01")).event_time).toEqual(at(2024));
    await g.relations.update(GLOBEX, { event_time: "2022-01-01" });
    await g.relations.update(GLOBEX, { event_time: "2026-01-01" });
    expect((await state("2022-01-01")).event_time).toEqual(at(2022));
  });

  it("an insert keeps a start corrected on a version after the first", async () => {
    const g = await graph("supersede");
    const row = {
      from_entity: "person:ann",
      type: "WORKS_AT",
      to_entity: "company:globex",
      event_time: "2022-01-01",
    };
    await g.insert.facts({ relations: [row] });
    await g.insert.facts({ relations: [{ ...row, properties: { role: "cto" } }] });
    await g.relations.correct(GLOBEX, { event_time: "2025-01-01" });
    const again = (await g.insert.facts({ relations: [row] })).relations[0]!;
    expect([again.revision, again.event_time, again.outcome]).toEqual([2, at(2025), "unchanged"]);
  });

  it("correct targets a revision and rejects bad input", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2020)]);
    await g.relations.update(ACME, { set_properties: { role: "cto" }, event_time: "2022-01-01" });
    const fixed = await g.relations.correct(ACME, { event_time: "2018-01-01", revision: 1 });
    expect([fixed.relation.revision, fixed.relation.event_time, fixed.changed]).toEqual([1, at(2018), []]);
    expect((await g.neighbors("person:ann", { as_of: "2019-01-01" })).relations.map((r) => r.properties)).toEqual([{}]);
    const unchanged = await g.relations.correct(ACME, { event_time: "2018-01-01", revision: 1 });
    expect(unchanged.relation.corrections).toHaveLength(1);
    await expect(g.relations.correct(ACME, { event_time: "2018-01-01", revision: 7 })).rejects.toMatchObject({
      message: expect.stringContaining("has no revision 7; its revisions run from 1 to 2"),
      field: "revision",
    });
    await expect(g.relations.correct(ACME, { event_time: null as never })).rejects.toMatchObject({
      message: expect.stringContaining("needs event_time"),
      field: "event_time",
    });
    await insert(g, [annAt("globex", 2023)]);
    await expect(g.relations.correct(ACME, { event_time: "2021-01-01" })).rejects.toMatchObject({
      code: "relation_invalidated",
    });
  });

  it.runIf(!spec.transactional || spec.name === "sqlite")(
    "correct again with the same time finishes one cut off before settling",
    async () => {
      const g = await graph("supersede");
      await insert(g, [annAt("acme", 2020)]);
      await insert(g, [annAt("globex", 2022)]);
      const original = g.store.createEdges.bind(g.store);
      let calls = 0;
      const spy = vi.spyOn(g.store, "createEdges").mockImplementation(async (...args) => {
        calls += 1;
        if (calls === 2) throw new Error("dropped");
        return original(...args);
      });
      await expect(g.relations.correct(GLOBEX, { event_time: "2025-01-01" })).rejects.toThrow("dropped");
      spy.mockRestore();
      const retry = await g.relations.correct(GLOBEX, { event_time: "2025-01-01" });
      expect([retry.relation.event_time, retry.changed]).toEqual([at(2025), [ACME]]);
      expect([
        await employers(g, "2021-06-01"),
        await employers(g, "2023-06-01"),
        await employers(g, "2026-06-01"),
      ]).toEqual([["company:acme"], ["company:acme"], ["company:globex"]]);
      expect((await g.relations.correct(GLOBEX, { event_time: "2025-01-01" })).changed).toEqual([]);
    },
  );

  it.runIf(!spec.transactional)(
    "correct again with the same time finishes one cut after retiring it before its rival",
    async () => {
      const g = await graph("supersede");
      await insert(g, [annAt("acme", 2020)]);
      await insert(g, [annAt("globex", 2022)]);
      const original = g.store.createEdges.bind(g.store);
      let calls = 0;
      const spy = vi.spyOn(g.store, "createEdges").mockImplementation(async (ns, from, to, rows) => {
        calls += 1;
        if (calls !== 2) return original(ns, from, to, rows);
        await original(
          ns,
          from,
          to,
          rows.filter((r) => r[3].is_current === false),
        );
        throw new Error("dropped");
      });
      await expect(g.relations.correct(GLOBEX, { event_time: "2019-01-01" })).rejects.toThrow("dropped");
      spy.mockRestore();
      expect([await g.relations.get(ACME), await g.relations.get(GLOBEX)]).toEqual([null, null]);
      const retry = await g.relations.correct(GLOBEX, { event_time: "2019-01-01" });
      expect([retry.relation.event_time, retry.relation.is_current, retry.changed]).toEqual([at(2019), false, [ACME]]);
      expect((await g.relations.get(ACME))!.is_current).toBe(true);
      expect([
        await employers(g, "2019-06-01"),
        await employers(g, "2021-06-01"),
        await employers(g, "2023-06-01"),
      ]).toEqual([["company:globex"], ["company:acme"], ["company:acme"]]);
    },
  );

  it("correct refuses a start at or after the next revision or the end", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2020)]);
    await g.relations.update(ACME, { set_properties: { role: "cto" }, event_time: "2022-01-01" });
    await expect(g.relations.correct(ACME, { event_time: "2024-01-01", revision: 1 })).rejects.toMatchObject({
      code: "invalid_argument",
      field: "event_time",
      message:
        `relation ${ACME} revision 1 cannot start at 2024-01-01T00:00:00+00:00; it must start before ` +
        "2022-01-01T00:00:00+00:00, when revision 2 starts",
    });
    await insert(g, [annAt("globex", 2030)]);
    await expect(g.relations.correct(ACME, { event_time: "2030-01-01" })).rejects.toMatchObject({
      message: expect.stringContaining("it must start before 2030-01-01T00:00:00+00:00, when it ends"),
    });
    expect([await employers(g, "2021-06-01"), await employers(g, "2031-06-01")]).toEqual([
      ["company:acme"],
      ["company:globex"],
    ]);
    expect((await g.relations.versions(ACME)).some((v) => v.corrections.length > 0)).toBe(false);
  });
}

await forEachStore("contradiction and as_of", suite);
