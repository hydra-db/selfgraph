import { expect, it } from "vitest";
import { checkCitations } from "../src/index.js";

it("flags a wrong Latin name inside a run", () => {
  const evidence = [{ n: 4, kind: "passage", id: "p4", text: "Intellectual property: Acme收购了Globex。" }];
  expect(checkCitations("Acme收购了Globex[4]。", evidence).ok).toBe(true);
  const report = checkCitations("Intel收购了Globex[4]。", evidence);
  expect(report.ok).toBe(false);
  expect(report.unsupported).toHaveLength(1);
});

it("checks a long unspaced run in bounded time", () => {
  const text = "阿克米公司在2021年收购了环球公司并且扩展了业务范围".repeat(200).slice(0, 4000);
  const evidence = [{ n: 1, kind: "passage", id: "p1", text }];
  const start = performance.now();
  const held = checkCitations(`${text.slice(2000)}${text.slice(0, 1999)}[1]。`, evidence);
  const lacking = checkCitations(`${text.slice(0, 3999)}猫[1]。`, evidence);
  expect(performance.now() - start).toBeLessThan(5000);
  expect([held.ok, lacking.ok]).toEqual([true, false]);
});
