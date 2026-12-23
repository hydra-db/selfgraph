import { expect, it } from "vitest";
import { checkCitations } from "../src/index.js";

const ACQUIRED = "阿克米公司在2021年收购了环球公司。";
const HQ = "環球公司の本社はパリにあります。";
const THAI = "บริษัทแอคมีซื้อบริษัทโกลเบ็กซ์ในปี 2021";
const EVIDENCE = [
  { n: 1, kind: "passage", id: "p1", text: ACQUIRED },
  { n: 2, kind: "passage", id: "p2", text: HQ },
  { n: 3, kind: "passage", id: "p3", text: THAI },
];

it("flags a wrong Latin name inside a run", () => {
  const evidence = [{ n: 4, kind: "passage", id: "p4", text: "Intellectual property: Acme收购了Globex。" }];
  expect(checkCitations("Acme收购了Globex[4]。", evidence).ok).toBe(true);
  const report = checkCitations("Intel收购了Globex[4]。", evidence);
  expect(report.ok).toBe(false);
  expect(report.unsupported).toHaveLength(1);
});

it("holds a Japanese answer that quotes the end of the record", () => {
  const report = checkCitations("本社はパリにあります[2]。", EVIDENCE);
  expect([report.ok, report.unsupported, report.uncited]).toEqual([true, [], []]);
});

it("takes the pieces of one run from different cited records", () => {
  const evidence = [
    { n: 1, text: "阿克米公司在2021年" },
    { n: 2, text: "公司收购了环球公司" },
  ];
  expect(checkCitations("阿克米公司收购了环球公司[1][2]。", evidence).ok).toBe(true);
});

it("ends a sentence at fullwidth stops so an uncited one is reported", () => {
  const report = checkCitations("阿克米公司在2021年收购了环球公司[1]。环球公司的总部在东京。", EVIDENCE);
  expect([report.ok, report.uncited, report.unsupported]).toEqual([false, ["环球公司的总部在东京。"], []]);
  for (const stop of ["！", "？"]) {
    const answer = `阿克米公司收购了环球公司[1]${stop}环球公司的总部在东京${stop}`;
    expect(checkCitations(answer, EVIDENCE).uncited).toEqual([`环球公司的总部在东京${stop}`]);
  }
});

it("keeps a marker after the stop with its sentence", () => {
  const report = checkCitations("阿克米公司收购了环球公司。[1]环球公司的总部在东京。[1]", EVIDENCE);
  expect(report.unsupported.map((u) => u.sentence)).toEqual(["环球公司的总部在东京。[1]"]);
  expect(report.uncited).toEqual([]);
});

it("fails a particle the record lacks even when the rest is held", () => {
  const report = checkCitations("阿克米公司收购了环球公司[1]。阿克米公司的环球公司[1]。", EVIDENCE);
  expect(report.unsupported.map((u) => u.missing)).toEqual([["阿克米公司的环球公司"]]);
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
