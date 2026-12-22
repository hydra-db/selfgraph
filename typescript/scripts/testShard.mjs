import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const UNTIMED = 5;

/**
 * Every test file vitest would run, relative to the package.
 *
 * @param dir (string): the folder to walk, relative to the package.
 * @return (string[]): the sorted test file paths.
 */
function testFiles(dir = "test") {
  return readdirSync(join(ROOT, dir), { withFileTypes: true })
    .flatMap((entry) => {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return testFiles(path);
      return path.endsWith(".test.ts") ? [path] : [];
    })
    .sort();
}

/**
 * Spread files over shards by recorded duration on the store under test, longest first, onto the lightest shard.
 *
 * @param files (string[]): the files to spread.
 * @param total (number): the number of shards.
 * @return (string[][]): the files of each shard.
 */
function shards(files, total) {
  const read = (name) => JSON.parse(readFileSync(join(ROOT, `test/${name}`), "utf8"));
  const own = `durations.${process.env.SELFGRAPH_TEST_STORES}.json`;
  const durations = { ...read("durations.json"), ...(existsSync(join(ROOT, `test/${own}`)) ? read(own) : {}) };
  const seconds = (file) => durations[file] ?? UNTIMED;
  const loads = Array(total).fill(0);
  const out = Array.from({ length: total }, () => []);
  for (const file of [...files].sort((a, b) => seconds(b) - seconds(a) || a.localeCompare(b))) {
    const lightest = loads.indexOf(Math.min(...loads));
    loads[lightest] += seconds(file);
    out[lightest].push(file);
  }
  return out;
}

const args = process.argv.slice(2);
const [index, total] = (args.includes("--shard") ? args[args.indexOf("--shard") + 1] : "1/1").split("/").map(Number);
if (!(Number.isInteger(index) && Number.isInteger(total) && index >= 1 && index <= total)) {
  throw new Error("--shard must be INDEX/TOTAL with 1 <= INDEX <= TOTAL");
}
const noStore = new Set(readFileSync(join(ROOT, "test/noStoreFiles.txt"), "utf8").split("\n").filter(Boolean));
let files = testFiles();
if (args.includes("--store-only")) files = files.filter((file) => !noStore.has(file));
if (args.includes("--python-pairs")) {
  files = files.filter((file) => readFileSync(join(ROOT, file), "utf8").includes("conformance/helpers"));
}
process.stdout.write(`${shards(files, total)[index - 1].join("\n")}\n`);
