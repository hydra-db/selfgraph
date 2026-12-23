import { expect, it } from "vitest";

import { checkCitations } from "../src/index.js";

it("splits a long run of sentence stops in linear time", () => {
  const evidence = [{ n: 1, kind: "passage", id: "p1", text: "Acme hired 40 engineers." }];
  for (const stop of [".", "!", "?"]) {
    const start = performance.now();
    const report = checkCitations(`${stop.repeat(60_000)}Z`, evidence);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(report.ok).toBe(false);
  }
  for (const unit of ["Dr. a ", "U.S. a "]) {
    const start = performance.now();
    const report = checkCitations(unit.repeat(40_000), evidence);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(report.ok).toBe(false);
  }
  expect(checkCitations("Acme hired 40 engineers... [1] Acme hired 40 engineers?! [1]", evidence).ok).toBe(true);
});
