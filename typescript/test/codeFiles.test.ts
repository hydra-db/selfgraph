import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { expect, it } from "vitest";
import { codeStamps } from "../src/cli.js";
import { checkRoots, limitsOf, MAX_ROOTS, type Walk, type WalkOptions, walk } from "../src/code/files.js";
import { ValidationError } from "../src/index.js";
import { CODE_LIMITS } from "../src/models.js";
import { tempDir } from "./helpers.js";

const base = tempDir("sg-code-files-");

/**
 * Write files under a root, then walk it.
 *
 * @param root (string): the root directory.
 * @param files (Record<string, string | Uint8Array>): file content by path relative to the root.
 * @param limits (unknown): the bounds to change.
 * @param options (Partial<WalkOptions>): languages, patterns and available, each optional.
 * @return (Promise<Walk>): the walk.
 */
async function scan(
  root: string,
  files: Record<string, string | Uint8Array>,
  limits: unknown = null,
  options: Partial<WalkOptions> = {},
): Promise<Walk> {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const [real, prefixes] = await checkRoots([root]);
  return walk(real, prefixes, {
    languages: options.languages ?? null,
    patterns: options.patterns ?? [],
    limits: limitsOf(limits),
    available: options.available ?? (() => true),
  });
}

const fresh = () => mkdtempSync(join(base, "t-"));

it("keeps a source folder named like a build folder when a not rule says so", async () => {
  const root = fresh();
  const files = { "build/out.py": "", "src/build/a.py": "", "src/release/b.py": "", "web/node_modules/c.py": "" };
  const out = await scan(root, files);
  expect([out.files.map((f) => f.path), out.ignored]).toEqual([[], 4]);
  writeFileSync(join(root, ".selfgraphignore"), "!src/build/\n");
  expect((await scan(root, {})).files.map((f) => f.path)).toEqual(["src/build/a.py"]);
  const kept = await scan(root, {}, null, { patterns: ["!release/", "!node_modules/"] });
  expect(kept.files.map((f) => f.path)).toEqual(["src/build/a.py", "src/release/b.py", "web/node_modules/c.py"]);
});

it("sees edits in a folder a not rule keeps when polling for watch", async () => {
  const root = fresh();
  await scan(root, {
    "build/out.py": "",
    "src/build/a.py": "x = 1\n",
    "vendor/v.py": "",
    ".selfgraphignore": "!src/build/\n",
  });
  const before = codeStamps([root], ["!vendor/"]);
  expect([...before.keys()].map((path) => relative(root, path).split(sep).join("/")).sort()).toEqual([
    ".selfgraphignore",
    "src/build/a.py",
    "vendor/v.py",
  ]);
  writeFileSync(join(root, "src", "build", "a.py"), "x = 22\n");
  expect(codeStamps([root], ["!vendor/"])).not.toEqual(before);
});

it("selects TSX files along with TypeScript", async () => {
  const root = fresh();
  const out = await scan(root, { "a.ts": "", "b.tsx": "", "c.js": "" }, null, { languages: ["typescript"] });
  expect(out.files.map((f) => f.path)).toEqual(["a.ts", "b.tsx"]);
  expect(out.skipped.map((s) => [s.path, s.reason])).toEqual([["c.js", "not_selected"]]);
  expect((await scan(root, {}, null, { languages: ["tsx"] })).files.map((f) => f.path)).toEqual(["b.tsx"]);
});

it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
  "reports unreadable files and directories",
  async () => {
    const root = fresh();
    await scan(root, { "a.py": "", "locked.py": "", "shut/c.py": "" });
    chmodSync(join(root, "locked.py"), 0);
    chmodSync(join(root, "shut"), 0);
    let out: Walk;
    try {
      out = await scan(root, {});
    } finally {
      chmodSync(join(root, "locked.py"), 0o644);
      chmodSync(join(root, "shut"), 0o755);
    }
    expect(out.files.map((f) => f.path)).toEqual(["a.py"]);
    expect(out.skipped.map((s) => [s.path, s.reason])).toEqual([["locked.py", "unreadable"]]);
    expect(out.notices.map((n) => [n.path, n.code])).toEqual([["shut", "unreadable_directory"]]);
  },
);

it("raises when a limit is exceeded and rejects bad limits", async () => {
  const root = fresh();
  const files = Object.fromEntries([0, 1, 2, 3].map((i) => [`m${i}.py`, "x = 1\n"]));
  expect((await scan(root, files, { files: 4, entries: 4, total_bytes: 24 })).files).toHaveLength(4);
  for (const [limits, message] of [
    [{ files: 3 }, "code index exceeds 3 source files; index a narrower folder"],
    [{ entries: 3 }, "code index exceeds 3 directory entries"],
    [{ total_bytes: 23 }, "code index exceeds 23 bytes of source"],
    [{ files: true }, "limits.files must be an integer, got boolean"],
  ] as Array<[unknown, string]>) {
    await expect(scan(root, {}, limits)).rejects.toThrow(ValidationError);
    await expect(scan(root, {}, limits)).rejects.toThrow(message);
  }
  expect([limitsOf(null), limitsOf({ files: 3 })]).toEqual([CODE_LIMITS, { ...CODE_LIMITS, files: 3 }]);
});

it("gives a notice for a nested go.mod or Cargo.toml the walk cannot use", async () => {
  const root = fresh();
  const files = { "go.mod": "", "go/go.mod": "", "rust/Cargo.toml": "", "web/package.json": "", "main.py": "" };
  const out = await scan(root, files);
  expect(out.notices.map((n) => [n.path, n.code])).toEqual([
    ["go/go.mod", "nested_project_file"],
    ["rust/Cargo.toml", "nested_project_file"],
  ]);
  expect(out.notices[0]!.message).toBe(
    "go.mod is read only at the top of a root, so imports through it are not resolved; index go as a root of its own",
  );
  expect((await scan(root, {}, null, { languages: ["rust"] })).notices.map((n) => n.path)).toEqual(["rust/Cargo.toml"]);
  expect((await scan(root, {}, null, { languages: ["python"] })).notices).toEqual([]);
});

it("checks and prefixes roots", async () => {
  const dir = fresh();
  const [one, two, twin] = [join(dir, "one"), join(dir, "x", "two"), join(dir, "y", "one")];
  for (const path of [join(one, "a.py"), join(two, "b.py"), join(twin, "c.py")]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  }
  const [real, prefixes] = await checkRoots([one, two]);
  expect([real, prefixes]).toEqual([
    [realpathSync(one), realpathSync(two)],
    ["one/", "two/"],
  ]);
  const out = await walk(real, prefixes, { languages: null, patterns: [], limits: CODE_LIMITS, available: () => true });
  expect(out.files.map((f) => [f.root, f.source_id])).toEqual([
    [0, "one/a.py"],
    [1, "two/b.py"],
  ]);
  expect((await checkRoots([one]))[1]).toEqual([""]);
  symlinkSync(one, join(dir, "ln"), "dir");
  for (const [roots, message] of [
    [[], "between 1 and 8 root directories, got 0"],
    [Array(MAX_ROOTS + 1).fill(one), "between 1 and 8 root directories, got 9"],
    [[""], "each code root must be a non-empty path"],
    [[join(dir, "missing")], "does not exist"],
    [[join(one, "a.py")], "must be a directory, not a file or a symbolic link"],
    [[join(dir, "ln")], "must be a directory, not a file or a symbolic link"],
    [[one, one], "code roots must not overlap"],
    [[dir, one], "code roots must not overlap"],
    [[one, twin], "code roots must have different directory names"],
  ] as Array<[string[], string]>) {
    await expect(checkRoots(roots)).rejects.toThrow(message);
  }
});

it("reads a file with LF line endings and no BOM", async () => {
  const out = await scan(fresh(), { "a.py": "\uFEFFx = 1\r\ny = 2\rz = 3\n" });
  expect(out.files.map((f) => f.text)).toEqual(["x = 1\ny = 2\nz = 3\n"]);
});
