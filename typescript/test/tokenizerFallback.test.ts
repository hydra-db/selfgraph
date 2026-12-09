import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, expect, it } from "vitest";
import { loadTokenizer } from "../src/chunking.js";
import { buildCli } from "./helpers.js";

const WARNING =
  "selfgraph: js-tiktoken is not installed; token counts and chunks fall back to a length estimate that differs from tiktoken; install js-tiktoken for exact counts";

beforeAll(buildCli);

it("warns once and reports an estimate when js-tiktoken is missing", () => {
  const hooks = pathToFileURL(join(import.meta.dirname, "fixtures/missingPackage.mjs")).href;
  const index = pathToFileURL(join(import.meta.dirname, "../dist/index.js")).href;
  const script = `const { loadTokenizer } = await import(${JSON.stringify(index)});
const first = await loadTokenizer();
await loadTokenizer();
console.log(JSON.stringify([first.exact, first.countTokens("abcdefgh")]));`;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: `--import ${hooks}`, SG_MISSING_PACKAGE: "js-tiktoken" },
  });
  expect([res.stdout.trim(), res.stderr.trim()]).toEqual(["[false,2]", WARNING]);
});

it("reports exact counts when js-tiktoken loads", async () => {
  expect((await loadTokenizer()).exact).toBe(true);
});
