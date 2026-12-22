import { expect, it } from "vitest";
import { SelfGraph } from "../src/client.js";
import { ValidationError } from "../src/errors.js";
import { forEachStore, freshGraphs, rowsCypher, type StoreSpec } from "./helpers.js";

const SLOW = "UNWIND range(1,1000) AS a UNWIND range(1,1000) AS b UNWIND range(1,1000) AS c RETURN sum(a*b+c) AS n";
const MEDIUM = "UNWIND range(1,1000) AS a UNWIND range(1,1000) AS b RETURN sum(a*b) AS n";
const caught = (p: Promise<unknown>) => p.catch((e: unknown) => e) as Promise<Error & { code: string; field: string }>;

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "cypher_limits");

  it.skipIf(spec.name === "hydradb" || spec.name === "sqlite")(
    "stops a slow query at its timeout, serves a concurrent list, and resets the timeout",
    async () => {
      const g = open();
      await g.entities.create("Ada", "Person");
      const start = performance.now();
      const listed = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return [await g.entities.list({ limit: 1 }), performance.now() - start] as const;
      })();
      const slow = await caught(g.runCypher(SLOW, null, { timeout: 0.3 }));
      const [page, waited] = await listed;
      expect(slow).toMatchObject({ code: "cypher_run_limit", field: "timeout" });
      expect(slow.message).toBe("run_cypher stopped the query at its timeout of 0.3 seconds");
      expect(page.items.map((e) => e.name)).toEqual(["Ada"]);
      expect(waited).toBeLessThan(5000);
      expect(await caught(g.runCypher(SLOW, null, { timeout: 0.001 }))).toMatchObject({
        code: "cypher_run_limit",
        field: "timeout",
      });
      expect(Number((await g.store.runCypher(MEDIUM)).rows[0]!.n)).toBe(250500250000);
    },
  );

  it.skipIf(spec.name === "sqlite")("caps rows, defaulting to the graph's cypher_max_rows", async () => {
    const g = open({ cypher_max_rows: 10 });
    const [ten, tenParams] = await rowsCypher(spec, g, 10);
    const [eleven, elevenParams] = await rowsCypher(spec, g, 11);
    expect((await g.runCypher(ten, tenParams)).rows).toHaveLength(10);
    const over = await caught(g.runCypher(eleven, elevenParams));
    expect(over).toMatchObject({ code: "cypher_run_limit", field: "max_rows" });
    expect(over.message).toBe("run_cypher stopped the query at its max_rows cap of 10 rows");
    expect((await g.runCypher(eleven, elevenParams, { max_rows: 11, timeout: 1e300 })).rows).toHaveLength(11);
  });

  it.each([
    [{ timeout: 0 }, "timeout must be a positive number of seconds, got 0"],
    [{ timeout: true }, "timeout must be a positive number of seconds, got True"],
    [{ max_rows: 1.5 }, "max_rows must be a positive integer, got 1.5"],
  ])("rejects %o with invalid_argument", async (limits, message) => {
    const err = await caught(open().runCypher("RETURN 1 AS n", null, limits as never));
    expect(err).toBeInstanceOf(ValidationError);
    expect(err).toMatchObject({ code: "invalid_argument", message });
    const store = spec.make();
    try {
      expect(() => new SelfGraph(store, { cypher_timeout: -1 })).toThrow(
        "cypher_timeout must be a positive number of seconds, got -1",
      );
    } finally {
      await store.close?.();
    }
  });
}

await forEachStore("run_cypher limits", suite);
