import { expect, it } from "vitest";
import { checkCitations } from "../src/index.js";

it("checks the sign, currency and percent mark of a number", () => {
  const text = "The temperature was 5C. The price was €1.2M. The rate was 5. The loss was $2.1M.";
  const evidence = [{ n: 1, kind: "passage", id: "p1", text }];
  expect(checkCitations("The temperature was 5C, the price was €1.2M, the rate was 5 [1].", evidence).ok).toBe(true);
  const wrong: Record<string, string[]> = {
    "The temperature was -5C [1].": ["-5"],
    "The price was $1.2M [1].": ["$1.2"],
    "The rate was 5% [1].": ["5%"],
    "The loss was -$2.1M [1].": ["-$2.1"],
    "The loss was −$2.1M [1].": ["−$2.1"],
    "The rate was ¥5 [1].": ["¥5"],
  };
  for (const [answer, missing] of Object.entries(wrong)) {
    expect(
      checkCitations(answer, evidence).unsupported.map((u) => u.missing),
      answer,
    ).toEqual([missing]);
  }
  for (const [answer, record, ok] of [
    ["Growth was 5 percent [1].", "Growth was 5%.", true],
    ["Growth was 5% [1].", "Growth was 5 percent.", true],
    ["Sales were USD 2.1M [1].", "Sales were $2.1M.", true],
    ["Sales were €2.1M [1].", "Sales were EUR 2.1M.", true],
    ["Sales were 2.1 EUR [1].", "Sales were €2.1.", true],
    ["Sales were £2.1M [1].", "Sales were GBP 2.1M.", true],
    ["Sales were 2.1M [1].", "Sales were $2.1M.", true],
    ["Acme charges $ 25 [1].", "Acme charges € 25.", false],
    ["Acme charges $ 25 [1].", "Acme charges €25.", false],
    ["Acme charges $25 [1].", "Acme charges $ 25.", true],
    ["Acme charges USD 25 [1].", "Acme charges $ 25.", true],
    ["Acme charges 25 [1].", "Acme charges € 25.", true],
    ["Acme charges ¥ 25 [1].", "Acme charges £ 25.", false],
    ["Acme charges £ 25 [1].", "Acme charges GBP 25.", true],
    ["It was 5C [1].", "It was -5C.", false],
    ["It was -5C [1].", "It was −5C.", true],
    ["It ranged 5-7C on 2021-03-05 [1].", "It ranged 5-7C on 2021-03-05.", true],
    ["COVID-19 cases rose [1].", "COVID-19 cases rose.", true],
    ["The loss of $2.1M was booked [1].", "The -$2.1M was booked.", false],
  ] as const) {
    expect(checkCitations(answer, [{ n: 1, kind: "passage", id: "p1", text: record }]).ok, answer).toBe(ok);
  }
});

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

it("compares full-width numbers in their plain form and reports them as written", () => {
  const cases: Array<[string, string, string[]]> = [
    ["２５％", "２５％", []],
    ["25%", "２５％", []],
    ["２５％", "25%", []],
    ["25％", "25", ["25％"]],
    ["－25", "25", ["－25"]],
    ["２５％", "３５％", ["２５"]],
    ["２．５％", "２．５％", []],
    ["１，０００", "1,000", []],
    ["１，０００", "１，００１", ["１，０００"]],
    ["２０２４－０１－０２", "２０２４－０１－０２", []],
    ["１０：３０", "10:31", ["３０", "１０：３０"]],
    ["＄５", "$5", []],
    ["＄５", "¥5", ["＄５"]],
    ["𝟐𝟓％", "𝟐𝟓％", []],
  ];
  for (const [claim, source, missing] of cases) {
    const evidence = [{ n: 1, kind: "passage", id: "p1", text: `Growth was ${source}.` }];
    const report = checkCitations(`Growth was ${claim} [1].`, evidence);
    expect([report.ok, report.unsupported.flatMap((u) => u.missing)], `${claim} | ${source}`).toEqual([
      !missing.length,
      missing,
    ]);
  }
});

it("keeps a number with a decimal or group separator whole", () => {
  const text =
    "Acme's revenue rose 3.5% to $1.2 billion in 2021, with 1,250 employees. Profit fell -0.4% to 12,000,000.";
  const evidence = [{ n: 1, kind: "passage", id: "p1", text }];
  for (const answer of [
    "Acme's revenue rose 3.5% to $1.2 billion in 2021 [1].",
    "Acme had 1,250 employees [1].",
    "Profit fell -0.4% to 12,000,000 [1].",
    "Acme's revenue rose 3.5. [1]",
    "Acme's revenue rose 3.5.[1] Acme had 1,250 employees [1].",
  ]) {
    expect(checkCitations(answer, evidence).ok).toBe(true);
  }
  const wrong: Record<string, string[]> = {
    "Acme's revenue rose 5.3% to $2.1 billion in 2021 [1].": ["5.3", "2.1"],
    "Acme had 250,1 employees in 2021 [1].": ["250,1"],
    "Acme had 1,205 employees [1].": ["1,205"],
    "Acme's revenue rose 35% in 2021 [1].": ["35"],
    "Acme's revenue rose 3 [1].": ["3"],
    "Profit fell -4.0% [1].": ["4.0"],
    "Profit fell 12,000,00 [1].": ["12,000,00"],
    "Acme's revenue rose 5.3. [1]": ["5.3"],
  };
  for (const [answer, missing] of Object.entries(wrong)) {
    const report = checkCitations(answer, evidence);
    expect([report.ok, report.unsupported.map((u) => u.missing)]).toEqual([false, [missing]]);
  }
  const glued = [{ n: 1, kind: "passage", id: "p2", text: "收入增长3.5%，v3.5" }];
  expect(checkCitations("收入增长3.5%[1]", glued).ok).toBe(true);
  expect(checkCitations("收入增长5.3%[1]", glued).unsupported.map((u) => u.missing)).toEqual([["5.3"]]);
  expect(checkCitations("v5.3 [1]", glued).unsupported.map((u) => u.missing)).toEqual([["v5", "3"]]);
});
