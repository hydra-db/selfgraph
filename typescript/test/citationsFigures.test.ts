import { expect, it } from "vitest";
import { checkCitations } from "../src/index.js";

it("keeps a superscript or a fraction apart from the digits before it", () => {
  const cases: Array<[string, string, string[]]> = [
    ["10²", "10²", []],
    ["10²", "102", ["10", "²", "10²"]],
    ["102", "10²", ["102"]],
    ["1½", "1½", []],
    ["1½", "1 1/2", []],
    ["1½", "11/2", ["1", "½", "1½"]],
    ["11/2", "1½", ["11", "11/2"]],
    ["2024", "2024¹", []],
    ["10₋₃", "10₋₃", []],
    ["10₋₃", "10-3", ["10₋₃", "₋₃"]],
    ["10-3", "10₋₃", ["10-3"]],
    ["１０²", "10²", []],
    ["10²", "10 in 2 regions", ["10²"]],
    ["10²", "2 and 10", ["10²"]],
    ["1½", "1 site, 1/2 staff", ["1½"]],
    ["10²", "10 2", ["10²"]],
    ["10²", "10₂", ["10²"]],
    ["10⁽²⁾", "10⁽²⁾", []],
    ["10⁽", "10", ["10⁽"]],
    ["10⁺²", "10⁺²", []],
    ["１．５²", "1.5²", []],
    ["１．５²", "1.5 or 5²", ["１．５²"]],
    ["1﹒5²", "1.5 or 5²", ["1﹒5²"]],
    ["10²", "10²⁰", ["²", "10²"]],
  ];
  for (const [claim, source, missing] of cases) {
    const evidence = [{ n: 1, kind: "passage", id: "p1", text: `Growth was ${source}.` }];
    const report = checkCitations(`Growth was ${claim} [1].`, evidence);
    expect(
      report.unsupported.flatMap((u) => u.missing),
      `${claim} | ${source}`,
    ).toEqual(missing);
  }
});
