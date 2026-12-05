import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import type { CitationReport, RetrievalResult, SelfGraph } from "../src/index.js";

export async function typedCalls(graph: SelfGraph): Promise<[RetrievalResult, CitationReport]> {
  const ids = ["person:jane"] as const;
  const result = await graph.retrieve(null, { entity_ids: ids, strategy: "bfs", numbered: true });
  // @ts-expect-error Each record needs text to support a citation.
  await graph.checkCitations("Jane founded Acme [1].", [{ n: 1 }]);
  return [result, await graph.checkCitations("Jane founded Acme [1].", result)];
}

test("typechecks public retrieval and citation calls", () => {
  const require = createRequire(import.meta.url);
  const result = spawnSync(
    process.execPath,
    [require.resolve("typescript/bin/tsc"), "--noEmit", "-p", "tsconfig.json"],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      encoding: "utf8",
    },
  );
  expect(result.status, result.error?.message ?? result.stdout + result.stderr).toBe(0);
});
