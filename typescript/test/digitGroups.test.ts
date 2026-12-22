import { expect, it } from "vitest";

import { checkCitations } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const SEPARATE = [
  ["The deal closed on 2021-03-05 [1].", "The deal closed on 2021-05-03."],
  ["The deal closed on 3/5/2021 [1].", "The deal closed on 5/3/2021."],
  ["Call 555-1234 [1].", "Call 1234-555."],
  ["The meeting starts at 10:30 [1].", "The meeting starts at 30:10."],
  ["The deal closed on 2021-03-05 [1].", "The deal closed on 2021/03/05."],
] as const;

it.each(SEPARATE)("1528 check_citations rejects %s against %s", (answer, record) => {
  const report = checkCitations(answer, [{ n: 1, text: record }]);
  expect(report.ok).toBe(false);
  expect(report.unsupported).toHaveLength(1);
});

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "digit-groups");

  it("1528 check_answerable keeps a digit group in order from the question", async () => {
    const g = open();
    await g.insert.facts({ entities: [{ type: "Company", name: "Acme" }], relations: [] });
    await g.insert.text("The Acme deal closed on 2021-05-03.", { source_id: "memo" });
    const verdict = async (date: string) => (await g.checkAnswerable(`Acme deal ${date}`)).verdict;
    expect([await verdict("2021-03-05"), await verdict("2021-05-03")]).toEqual(["partial", "answerable"]);
  });
}

await forEachStore("digit groups (#1528)", suite);
