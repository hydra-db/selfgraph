import { expect, it } from "vitest";

import { checkCitations } from "../src/index.js";
import { answerability } from "../src/retrieval.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const SEPARATE = [
  ["The deal closed on 2021-03-05 [1].", "The deal closed on 2021-05-03."],
  ["The deal closed on 3/5/2021 [1].", "The deal closed on 5/3/2021."],
  ["Call 555-1234 [1].", "Call 1234-555."],
  ["The meeting starts at 10:30 [1].", "The meeting starts at 30:10."],
  ["The deal closed on 2021-03-05 [1].", "The deal closed on 2021/03/05."],
] as const;
const MERGE = [
  ["The deal closed on 2021-03-05 [1].", "The deal closed on 2021-03-05."],
  ["Call 555-1234 [1].", "Call 555-1234 after noon."],
  ["The meeting starts at 10:30 [1].", "The meeting starts at 10:30-11:30 on Friday."],
  ["The deal closed on 2021-03-05 [1].", "The deal closed on 2021-03-05-14."],
] as const;

it.each(SEPARATE)("1528 check_citations rejects %s against %s", (answer, record) => {
  const report = checkCitations(answer, [{ n: 1, text: record }]);
  expect(report.ok).toBe(false);
  expect(report.unsupported).toHaveLength(1);
});

it("1528 check_citations accepts the same digit groups and rejects the changed ones", () => {
  const verdict = ([answer, record]: readonly [string, string]) => checkCitations(answer, [{ n: 1, text: record }]).ok;
  expect(MERGE.map(verdict)).toEqual(MERGE.map(() => true));
  expect(SEPARATE.map(verdict)).toEqual(SEPARATE.map(() => false));
  const started = performance.now();
  const record = `Codes ${Array(1600).fill("12").join("-")}`;
  expect(checkCitations("Codes 12-12 [1].", [{ n: 1, text: record }]).ok).toBe(true);
  expect(performance.now() - started).toBeLessThan(1000);
});

const event = (name: string) => ({
  warnings: [],
  id: "event:one",
  type: "Event",
  name,
  aliases: [],
  external_ids: {},
  properties: {},
  source_count: 0,
  created_at: new Date("2026-01-01T00:00:00Z"),
  updated_at: new Date("2026-01-01T00:00:00Z"),
  outcome: null,
  relevance: null,
  relevance_at: null,
  placeholder: false,
});

it("1528 check_answerable keeps a digit group in order", () => {
  const rows = [
    ["Closing 2021-05-03", "2021-03-05", "missing"],
    ["Closing 2021-05-03", "2021-05-03", "entity"],
    ["Hearing 10:30-11:30", "30:10", "missing"],
    ["Hearing 10:30-11:30", "10:30", "entity"],
    ["Call 1234-555", "555-1234", "missing"],
  ] as const;
  const statuses = rows.map(
    ([name, term]) => answerability("when", [term], [event(name)], [], [], null, 3).terms[0]!.status,
  );
  expect(statuses).toEqual(rows.map(([, , status]) => status));
});

it("1528 digit groups fold dashes and stay linear on a long number", () => {
  const nb = "On 2021\u201103\u201105 [1].";
  const ok = (answer: string, text: string) => checkCitations(answer, [{ n: 1, text }]).ok;
  expect(ok("From 10:30\u201311:30 [1].", "From 10:30-11:30.")).toBe(true);
  expect(ok("From 10:30-11:30 [1].", "From 10:30\u201311:30.")).toBe(true);
  expect(ok(nb, "On 2021-03-05.")).toBe(true);
  expect(ok(nb, "On 2021\u201105\u201103.")).toBe(false);
  const started = performance.now();
  const long = ok(`Code ${"7".repeat(20000)} [1].`, `Code ${"7".repeat(20000)}`);
  expect(long).toBe(true);
  expect(performance.now() - started).toBeLessThan(1000);
});

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "digit-groups");

  it("1528 check_answerable keeps a digit group in order inside a passage", async () => {
    const g = open();
    await g.insert.facts({ entities: [{ type: "Company", name: "Acme" }], relations: [] });
    await g.insert.text("Acme revenue was 1.2 million on 2021-05-03.", { source_id: "memo" });
    const verdict = async (term: string) => (await g.checkAnswerable("when", { terms: ["Acme", term] })).verdict;
    expect([await verdict("2021-03-05"), await verdict("2021-05-03")]).toEqual(["partial", "answerable"]);
  });

  it("1528 check_answerable keeps a digit group in order from the question", async () => {
    const g = open();
    await g.insert.facts({ entities: [{ type: "Company", name: "Acme" }], relations: [] });
    await g.insert.text("The Acme deal closed on 2021-05-03.", { source_id: "memo" });
    const verdict = async (date: string) => (await g.checkAnswerable(`Acme deal ${date}`)).verdict;
    expect([await verdict("2021-03-05"), await verdict("2021-05-03")]).toEqual(["partial", "answerable"]);
  });
}

await forEachStore("digit groups (#1528)", suite);
