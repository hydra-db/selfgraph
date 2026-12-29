import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { expect, it, vi } from "vitest";
import { codeStamps } from "../src/cli.js";
import { checkRoots, limitsOf, type Walk, type WalkOptions, walk } from "../src/code/files.js";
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

/**
 * Build a repository whose ignore rules above apps/web exclude most of its files.
 *
 * @param dir (string): the test folder.
 * @return (Promise<[string, string]>): the repository root and the apps/web subfolder.
 */
async function repo(dir: string): Promise<[string, string]> {
  const home = join(dir, "home");
  mkdirSync(join(home, "xdg"), { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, "xdg"));
  writeFileSync(join(home, ".gitconfig"), "[core]\n\texcludesFile = ~/global-ignore\n");
  writeFileSync(join(home, "global-ignore"), "*.draft.py\n");
  const root = join(dir, "repo");
  mkdirSync(join(root, ".git", "info"), { recursive: true });
  writeFileSync(join(root, ".git", "info", "exclude"), "local_only.py\n");
  writeFileSync(join(root, ".gitignore"), "*.gen.py\ngenerated/\napps/web/anchored.py\n");
  writeFileSync(join(root, ".selfgraphignore"), "secret.py\n");
  mkdirSync(join(root, "apps"), { recursive: true });
  writeFileSync(join(root, "apps", ".gitignore"), "mid.py\n");
  const sub = join(root, "apps", "web");
  await scan(sub, {
    "main.py": "",
    "keep.py": "",
    "app.gen.py": "",
    "generated/g.py": "",
    "local_only.py": "",
    "secret.py": "",
    "mid.py": "",
    "anchored.py": "",
    "x.draft.py": "",
  });
  return [root, sub];
}

it("indexes nothing under a root an ignore rule above it excludes", async () => {
  const [root, sub] = await repo(fresh());
  try {
    writeFileSync(join(root, ".gitignore"), "/apps/\n");
    const out = await scan(sub, {});
    expect([out.files, out.ignored]).toEqual([[], 1]);
    expect(out.notices.map((n) => [n.path, n.code])).toEqual([["", "ignored_root"]]);
    const stamps = codeStamps([sub], []);
    expect([...stamps.keys()].filter((path) => !relative(sub, path).startsWith(".."))).toEqual([]);
    expect(stamps.has(realpathSync(join(root, ".gitignore")))).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("sees ignore rule edits above the root when polling for watch", async () => {
  const dir = fresh();
  const [root, sub] = await repo(dir);
  const home = join(dir, "home");
  try {
    let seen = codeStamps([sub], []);
    const edits = [
      () => writeFileSync(join(root, ".gitignore"), "*.gen.py\ngenerated/\napps/web/main.py\n"),
      () => writeFileSync(join(root, "apps", ".selfgraphignore"), "keep.py\n"),
      () => rmSync(join(root, "apps", ".selfgraphignore")),
      () => writeFileSync(join(root, ".git", "info", "exclude"), "local_only.py\nmain.py\n"),
      () => writeFileSync(join(home, "global-ignore"), "*.draft.py\nkeep.py\n"),
      () => rmSync(join(root, ".selfgraphignore")),
      () => writeFileSync(join(home, ".gitconfig"), "[core]\n\texcludesFile = ~/other-ignore\n"),
    ];
    for (const edit of edits) {
      edit();
      const found = codeStamps([sub], []);
      expect(found).not.toEqual(seen);
      seen = found;
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it.skipIf(process.platform === "win32")(
  "reports a named pipe in place of an ignore file without waiting",
  async () => {
    const [root, sub] = await repo(fresh());
    const pipes = [join(root, ".git", "info", "exclude"), join(sub, ".gitignore")];
    rmSync(pipes[0]!);
    execFileSync("mkfifo", pipes);
    const writers = pipes.map((pipe) => spawn("sh", ["-c", 'sleep 8; : > "$0"', pipe]));
    try {
      const began = performance.now();
      const out = await scan(sub, {});
      expect(performance.now() - began).toBeLessThan(5000);
      expect(out.files.map((f) => f.path)).toEqual(["keep.py", "local_only.py", "main.py"]);
      expect(out.notices.map((n) => [n.path, n.code, n.message])).toEqual([
        ["", "unreadable_ignore_file", ".git/info/exclude cannot be read; its rules are not applied"],
        [".gitignore", "unreadable_ignore_file", "the ignore file cannot be read; its rules are not applied"],
      ]);
    } finally {
      for (const writer of writers) writer.kill();
      vi.unstubAllEnvs();
    }
  },
  30_000,
);

it("keeps a readable exclude file when the other cannot be read", async () => {
  const dir = fresh();
  const [root, sub] = await repo(dir);
  const home = join(dir, "home");
  try {
    writeFileSync(join(root, ".git", "info", "exclude"), `${"#".repeat(70_000)}\n`);
    let out = await scan(sub, {});
    expect(out.files.map((f) => f.path)).toEqual(["keep.py", "local_only.py", "main.py"]);
    expect(out.notices.map((n) => [n.path, n.code, n.message])).toEqual([
      ["", "unreadable_ignore_file", ".git/info/exclude cannot be read; its rules are not applied"],
    ]);
    writeFileSync(join(root, ".git", "info", "exclude"), "local_only.py\n");
    writeFileSync(join(home, "global-ignore"), `${"#".repeat(70_000)}\n`);
    out = await scan(sub, {});
    expect(out.files.map((f) => f.path)).toEqual(["keep.py", "main.py", "x.draft.py"]);
    expect(out.notices.map((n) => [n.path, n.code, n.message])).toEqual([
      ["", "unreadable_ignore_file", "the global excludes file cannot be read; its rules are not applied"],
    ]);
  } finally {
    vi.unstubAllEnvs();
  }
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
    "go.mod cannot be read, is over 262144 bytes, or names no package, so imports through it are not resolved",
  );
  expect((await scan(root, {}, null, { languages: ["rust"] })).notices.map((n) => n.path)).toEqual(["rust/Cargo.toml"]);
  const used = { "go/go.mod": "module example.com/go\n", "rust/Cargo.toml": '[package]\nname = "rust"\n' };
  expect((await scan(root, { ...used, "all/Cargo.toml": "[workspace]\n" })).notices).toEqual([]);
  writeFileSync(join(root, "web/package.json"), " ".repeat(262_145));
  expect((await scan(root, {})).notices.map((n) => n.path)).toEqual(["web/package.json"]);
  writeFileSync(join(root, "web/package.json"), "");
  expect((await scan(root, {}, null, { languages: ["python"] })).notices).toEqual([]);
});
