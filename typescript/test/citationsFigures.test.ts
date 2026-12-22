import { expect, it } from "vitest";
import { checkCitations } from "../src/index.js";

it("preserves marks and original spelling across citation number widths", () => {
  for (const [claim, source, missing] of [
    ["２５％", "２５％", []],
    ["25%", "２５％", []],
    ["２５％", "25%", []],
    ["25％", "25", ["25％"]],
    ["－25", "25", ["－25"]],
    ["－２．５％", "-2.5%", []],
    ["￥１，２００", "¥1,200", []],
    ["ＵＳＤ ２５", "$25", []],
    ["２５ ｐｅｒｃｅｎｔ", "25%", []],
    ["２０２４－０１－０２", "2024-01-02", []],
    ["２５％", "26%", ["２５"]],
    ["３．５％", "3.5", ["３．５％"]],
    ["２５％ and 25", "25", ["２５％"]],
  ] as const) {
    const evidence = [{ n: 1, kind: "passage", id: "p1", text: `Growth was ${source}.` }];
    const report = checkCitations(`Growth was ${claim} [1].`, evidence);
    expect(report.ok, claim).toBe(!missing.length);
    expect(
      report.unsupported.map((u) => u.missing),
      claim,
    ).toEqual(missing.length ? [missing] : []);
  }
});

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
