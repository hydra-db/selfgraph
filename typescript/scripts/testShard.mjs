import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const UNTIMED = 5;
const WORKERS = 3;
const SHARED_STATE = /beforeAll\(|^ {2}let /m;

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
 * A file longer than a shard's fair share per worker is cut into parts that run its tests round robin on different shards,
 * unless its tests share state set up once (a beforeAll or a suite level let).
 *
 * @param files (string[]): the files to spread.
 * @param total (number): the number of shards.
 * @return (Array<Array<{ file: string; part: string | null }>>): each shard's files, with the part of each cut file.
 */
function shards(files, total) {
  const read = (name) => JSON.parse(readFileSync(join(ROOT, `test/${name}`), "utf8"));
  const own = `durations.${process.env.SELFGRAPH_TEST_STORES}.json`;
  const durations = { ...read("durations.json"), ...(existsSync(join(ROOT, `test/${own}`)) ? read(own) : {}) };
  const seconds = (file) => durations[file] ?? UNTIMED;
  const share = files.reduce((sum, file) => sum + seconds(file), 0) / (total * WORKERS);
  const pieces = files.flatMap((file) => {
    const whole = SHARED_STATE.test(readFileSync(join(ROOT, file), "utf8"));
    const count = whole ? 1 : Math.min(total, Math.max(1, Math.ceil(seconds(file) / share)));
    return Array.from({ length: count }, (_, i) => ({
      file,
      part: count > 1 ? `${i + 1}/${count}` : null,
      seconds: seconds(file) / count,
    }));
  });
  const loads = Array(total).fill(0);
  const out = Array.from({ length: total }, () => []);
  for (const piece of pieces.sort((a, b) => b.seconds - a.seconds || a.file.localeCompare(b.file))) {
    const open = loads.map((load, i) => [load, i]).filter(([, i]) => !out[i].some((p) => p.file === piece.file));
    const [, lightest] = open.reduce((best, next) => (next[0] < best[0] ? next : best));
    loads[lightest] += piece.seconds;
    out[lightest].push({ file: piece.file, part: piece.part });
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
const mine = shards(files, total)[index - 1];
if (args.includes("--parts")) {
  process.stdout.write(`${JSON.stringify(Object.fromEntries(mine.filter((p) => p.part).map((p) => [p.file, p.part])))}\n`);
} else {
  process.stdout.write(`${mine.map((p) => p.file).join("\n")}\n`);
}
