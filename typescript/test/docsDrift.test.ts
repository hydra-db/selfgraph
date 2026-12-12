import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../src/index.js";
import { servedTools, TOOLS } from "../src/mcp.js";
import { pinnedNamespace } from "../src/runtime.js";

const ROOT = new URL("../../", import.meta.url);
const DOC_DIRS: Array<[string, boolean]> = [
  ["", false],
  ["docs", false],
  ["examples", false],
  ["skill", true],
  ["typescript", false],
];
const COUNT_CLAIM = /\b\d+ (?:\[?MCP\]?(?:\([^)]*\))? )?tools\b|\btool count\b|\b\d+ of the \d+\b/gi;
const FENCE = /^( *)```.*?^\1```/gms;
const DOC_LINK = /\]\(([^)\s#]*)#([^)\s]+)\)/g;
const REPO = "https://github.com/hydra-db/selfgraph/blob/main/";
const EMBEDDED_DEFAULT =
  /\bdefault:? (?:embedded )?`?(?:sqlite|kuzu)`? (?:store|at)\b|\b(?:sqlite|kuzu)`?,? \(?the default\b/gi;
const STATED_COUNTS =
  /Both servers register the same (\d+) tools with `--tools all`\. Read-only mode serves (\d+) of them\./;

/**
 * Read a repository file as text.
 *
 * @param path (string): path from the repository root.
 * @return (string): the text.
 */
const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

/**
 * Cut the "Tools" section out of the MCP docs.
 *
 * @param doc (string): the text of docs/mcp.md.
 * @return (string): the section text, up to the next heading.
 */
const toolsSection = (doc: string): string => doc.split("\n## Tools\n")[1].split("\n#")[0];

/**
 * List the tool names in the first column of the MCP docs tool table.
 *
 * @param doc (string): the text of docs/mcp.md.
 * @return (string[]): every backticked name in the first column, in table order.
 */
function toolsTable(doc: string): string[] {
  const rows = toolsSection(doc)
    .split("\n")
    .filter((line) => line.startsWith("| `"));
  return rows.flatMap((line) => [...line.split("|")[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]));
}

it("states the registered tools in the MCP docs", () => {
  const doc = read("docs/mcp.md");
  const stated = STATED_COUNTS.exec(toolsSection(doc));
  const pinned = pinnedNamespace({ ...DEFAULT_SETTINGS, read_only: true });
  expect([Number(stated?.[1]), Number(stated?.[2])]).toEqual([TOOLS.length, servedTools(true, "all", pinned).length]);
  expect(toolsTable(doc).sort()).toEqual(TOOLS.map((t) => t.name).sort());
});

/**
 * List the Markdown files the docs drift checks read.
 *
 * @return (string[]): paths from the repository root, sorted.
 */
const docFiles = (): string[] =>
  DOC_DIRS.flatMap(([dir, recursive]) =>
    readdirSync(new URL(dir ? `${dir}/` : "", ROOT), { recursive })
      .map(String)
      .filter((f) => f.endsWith(".md"))
      .map((f) => (dir ? `${dir}/${f}` : f)),
  ).sort();

/**
 * List the anchors GitHub derives from the headings of a Markdown page.
 *
 * @param text (string): the page text.
 * @return (Set<string>): each heading's slug, suffixed `-1`, `-2`, ... when repeated.
 */
function anchors(text: string): Set<string> {
  const counts = new Map<string, number>();
  const found = new Set<string>();
  for (const [, heading] of text.replace(FENCE, "").matchAll(/^#+ (.+?)\s*$/gm)) {
    const slug = heading
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_\- ]/gu, "")
      .replaceAll(" ", "-");
    const n = (counts.get(slug) ?? -1) + 1;
    counts.set(slug, n);
    found.add(n ? `${slug}-${n}` : slug);
  }
  return found;
}

it("states tool counts only in the MCP tools section", () => {
  const files = docFiles();
  const strip = (file: string, text: string): string => {
    if (file !== "docs/mcp.md") return text;
    const section = toolsSection(text);
    return text.replace(section, section.replace(STATED_COUNTS, ""));
  };
  const claims = files.flatMap((file) =>
    [...strip(file, read(file)).matchAll(COUNT_CLAIM)].map((m) => `${file}: ${m[0]}`),
  );
  expect(claims).toEqual([]);
});

it("does not call an embedded store the default in the docs", () => {
  const claims = docFiles().flatMap((file) =>
    [...read(file).matchAll(EMBEDDED_DEFAULT)].map((m) => `${file}: ${m[0]}`),
  );
  expect(claims).toEqual([]);
});

it("names every registered tool in the MCP docs", () => {
  const doc = read("docs/mcp.md");
  expect(TOOLS.map((t) => t.name).filter((name) => !doc.includes(`\`${name}\``))).toEqual([]);
});

it("lists every example in the examples README", () => {
  const readme = read("examples/README.md");
  const files = [
    ...readdirSync(new URL("../../examples", import.meta.url)).filter((f) => f.endsWith(".py")),
    ...readdirSync(new URL("../examples", import.meta.url)).filter((f) => f.endsWith(".mjs")),
  ];
  expect(files.length).toBeGreaterThan(0);
  expect(files.filter((f) => !readme.includes(`\`${f}\``)).sort()).toEqual([]);
});

it("links docs only to headings that exist", () => {
  const broken = docFiles().flatMap((file) =>
    [...read(file).replace(FENCE, "").matchAll(DOC_LINK)]
      .filter(([, target]) => !target.startsWith("http") || target.startsWith(REPO))
      .filter(([, target, anchor]) => {
        const page = target.startsWith(REPO) ? target.slice(REPO.length) : target ? join(dirname(file), target) : file;
        return !existsSync(new URL(page, ROOT)) || !anchors(read(page)).has(anchor);
      })
      .map(([, target, anchor]) => `${file}: ${target}#${anchor}`),
  );
  expect(broken).toEqual([]);
});

it("keeps the README examples plain JavaScript that every supported Node parses", () => {
  const failed = [...read("typescript/README.md").matchAll(/^```ts\n(.*?)^```/gms)]
    .map(([, code]) =>
      spawnSync(process.execPath, ["--input-type=module", "--check"], { input: code, encoding: "utf8" }),
    )
    .flatMap((run, i) =>
      run.status === 0 ? [] : [`block ${i}: ${run.stderr.split("\n").find((l) => l.startsWith("SyntaxError"))}`],
    );
  expect(failed).toEqual([]);
});
