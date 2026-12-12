import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, type Format } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildCli } from "./helpers.js";

const DIST = join(import.meta.dirname, "../dist");
const PEERS = /node_modules[\\/](@opentelemetry|js-tiktoken|web-tree-sitter|kuzu|pg|koffi|falkordb|ai|@ai-sdk)[\\/]/;
const SQLITE = Boolean(process.getBuiltinModule?.("node:sqlite"));
const BODY = `(async () => {
console.log(entityId("Person", "Ada Lovelace"));
if (process.getBuiltinModule?.("node:sqlite")) {
  const graph = new SelfGraph(new SQLiteStore(":memory:"));
  await graph.insert.facts({ entities: [{ type: "Person", name: "Ada Lovelace" }] });
  console.log((await graph.entities.get("person:ada-lovelace")).name);
  await graph.close();
}
})();`;
const APPS = {
  "app.mjs": `import { entityId, SelfGraph, SQLiteStore } from ${JSON.stringify(join(DIST, "index.js"))};\n${BODY}`,
  "app.cjs": `const { entityId, SelfGraph, SQLiteStore } = require(${JSON.stringify(join(DIST, "index.cjs"))});\n${BODY}`,
};
const BANNER =
  "import { createRequire as topLevelCreateRequire } from 'node:module'; const require = topLevelCreateRequire(import.meta.url);";
const EXPECTED = SQLITE ? "person:ada-lovelace\nAda Lovelace" : "person:ada-lovelace";

let dir: string;

beforeAll(() => {
  buildCli();
  dir = mkdtempSync(join(tmpdir(), "sg-bundle-"));
  for (const [name, source] of Object.entries(APPS)) writeFileSync(join(dir, name), source);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("an app bundled with esbuild", () => {
  it.each<[string, Format]>([
    ["app.mjs", "cjs"],
    ["app.mjs", "esm"],
    ["app.cjs", "cjs"],
  ])("%s as %s runs and leaves optional peers to run time", async (app, format) => {
    const outfile = join(dir, `${app}.${format}.${format === "esm" ? "mjs" : "cjs"}`);
    const result = await build({
      entryPoints: [join(dir, app)],
      outfile,
      bundle: true,
      platform: "node",
      format,
      metafile: true,
      logLevel: "silent",
      banner: format === "esm" ? { js: BANNER } : {},
    });
    const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", outfile], {
      encoding: "utf8",
      cwd: dir,
    });
    expect([run.stdout.trim(), run.stderr.trim()]).toEqual([EXPECTED, ""]);
    expect(Object.keys(result.metafile!.inputs).filter((path) => PEERS.test(path))).toEqual([]);
  });
});
