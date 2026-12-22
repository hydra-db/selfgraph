import { expect, it } from "vitest";
import { checkCitations } from "../src/index.js";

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
