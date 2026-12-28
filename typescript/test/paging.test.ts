import { describe, expect, it } from "vitest";
import { scan } from "../src/ops.js";

const lister =
  (total: number, limits: number[], serverCap = Number.POSITIVE_INFINITY) =>
  async (skip: number, limit: number): Promise<number[]> => {
    limits.push(limit);
    const size = Math.max(0, Math.min(total - skip, limit, serverCap));
    return Array.from({ length: size }, (_, i) => skip + i);
  };

describe("paged reads", () => {
  it("a long read takes a few growing pages", async () => {
    const limits: number[] = [];
    const rows = await scan(lister(51_000, limits));
    expect(rows).toEqual(Array.from({ length: 51_000 }, (_, i) => i));
    expect(limits).toEqual([500, 1000, 2000, 4000, ...Array(7).fill(8000)]);
  });

  it.each([undefined, 500, 1200, 5000])("reads every row under a server row cap of %s", async (serverCap) => {
    for (const total of [0, 499, 500, 501, 1500, 1501, 12_345]) {
      expect(await scan(lister(total, [], serverCap))).toEqual(Array.from({ length: total }, (_, i) => i));
    }
  });
});
