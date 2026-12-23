import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { build, type Format } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import { buildCli, tempDir } from "./helpers.js";

const DIST = join(import.meta.dirname, "../dist");
const RUN_TIME =
  /node_modules[\\/](neo4j-driver|@opentelemetry|js-tiktoken|web-tree-sitter|kuzu|pg|koffi|falkordb|ai|@ai-sdk)[\\/]/;
const SQLITE = Boolean(process.getBuiltinModule?.("node:sqlite"));
const BODY = `(async () => {
console.log(entityId("Person", "Ada Lovelace"));
await new Neo4jStore("bolt://127.0.0.1:1").close();
if (process.getBuiltinModule?.("node:sqlite")) {
  const graph = new SelfGraph(new SQLiteStore(":memory:"));
  await graph.insert.facts({ entities: [{ type: "Person", name: "Ada Lovelace" }] });
  console.log((await graph.entities.get("person:ada-lovelace")).name);
  await graph.close();
}
})();`;
const APPS = {
  "app.mjs": `import { entityId, Neo4jStore, SelfGraph, SQLiteStore } from ${JSON.stringify(join(DIST, "index.js"))};\n${BODY}`,
  "app.cjs": `const { entityId, Neo4jStore, SelfGraph, SQLiteStore } = require(${JSON.stringify(join(DIST, "index.cjs"))});\n${BODY}`,
};
const EXPECTED = SQLITE ? "person:ada-lovelace\nAda Lovelace" : "person:ada-lovelace";

const dir = tempDir("sg-bundle-");

beforeAll(() => {
  buildCli();
  for (const [name, source] of Object.entries(APPS)) writeFileSync(join(dir, name), source);
});

describe("an app bundled with esbuild", () => {
  it.each<[string, Format]>([
    ["app.mjs", "cjs"],
    ["app.mjs", "esm"],
    ["app.cjs", "cjs"],
  ])("%s as %s runs and leaves neo4j-driver and optional peers to run time", async (app, format) => {
    const outfile = join(dir, `${app}.${format}.${format === "esm" ? "mjs" : "cjs"}`);
    const result = await build({
      entryPoints: [join(dir, app)],
      outfile,
      bundle: true,
      platform: "node",
      format,
      metafile: true,
      logLevel: "silent",
    });
    const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", outfile], {
      encoding: "utf8",
      cwd: dir,
      env: { ...process.env, NODE_PATH: join(import.meta.dirname, "../node_modules") },
    });
    expect([run.stdout.trim(), run.stderr.trim()]).toEqual([EXPECTED, ""]);
    expect(Object.keys(result.metafile!.inputs).filter((path) => RUN_TIME.test(path))).toEqual([]);
  });
});
