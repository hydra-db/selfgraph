import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { fileUrlPath, withRoots } from "../src/code/remote.js";
import { callTool, close, configure } from "../src/mcp.js";
import { codeRoots, DEFAULT_SETTINGS } from "../src/runtime.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir, tempKuzu, uniqueNs } from "./helpers.js";

vi.mock("node:fs/promises", { spy: true });

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "remote");
  const root = join(tempDir("sg-remote-"), "sample.git");
  mkdirSync(root);
  git(root, "init", "-b", "main");
  writeFileSync(join(root, "app.py"), "def first():\n    return 1\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "First");
  git(root, "tag", "v1");
  git(root, "branch", "old");
  writeFileSync(join(root, "app.py"), "def second():\n    return 2\n");
  git(root, "commit", "-am", "Second");
  const url = pathToFileURL(root).href;

  beforeEach(() => vi.spyOn(process, "cwd").mockReturnValue(realpathSync(dirname(root))));
  afterEach(() => vi.restoreAllMocks());
  const uri = tempKuzu("sg-remote-surfaces-");
  beforeAll(buildCli);

  it("rejects a local source whose .git points outside the working directory", () => {
    const work = tempDir("sg-remote-pointer-");
    const outside = join(tempDir("sg-remote-pointer-out-"), "outside.git");
    mkdirSync(outside);
    git(outside, "init");
    const inside = join(work, "inside");
    mkdirSync(inside);
    writeFileSync(join(inside, ".git"), `gitdir: ${outside}/.git\n`);
    vi.spyOn(process, "cwd").mockReturnValue(realpathSync(work));
    expect(() => codeRoots([pathToFileURL(inside).href])).toThrow(
      "local code repository must resolve inside the working directory",
    );
  });

  it("rejects a local source whose .git/commondir points outside the working directory", () => {
    const scratch = tempDir("sg-remote-commondir-");
    const outside = join(scratch, "outside");
    mkdirSync(outside);
    git(outside, "init");
    const decoy = join(scratch, "work", "decoy", ".git");
    mkdirSync(decoy, { recursive: true });
    writeFileSync(join(decoy, "HEAD"), "ref: refs/heads/main\n");
    symlinkSync(join(outside, ".git"), join(decoy, " inner"));
    mkdirSync(join(decoy, "inner"));
    vi.spyOn(process, "cwd").mockReturnValue(realpathSync(join(scratch, "work")));
    for (const commondir of ["../../../outside/.git\n", " inner\n", "inner\nx\n"]) {
      writeFileSync(join(decoy, "commondir"), commondir);
      expect(() => codeRoots([pathToFileURL(dirname(decoy)).href])).toThrow(
        "local code repository must resolve inside the working directory",
      );
    }
  });

  it("forwards remote refs through CLI and MCP and rejects remote watch", async () => {
    const args = ["--store", "kuzu", "--uri", uri, "--namespace", "remote_cli", "code", "index", url];
    const options = { cwd: dirname(root), env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined } };
    const once = runCli([...args, "--ref", "v1"], options);
    expect(once.code).toBe(0);
    const expected = await open().code.index(url, { ref: "v1" });
    expect(once.out).toMatchObject({
      files: [{ path: "sample/app.py", source_version: expected.files[0]!.source_version }],
    });
    const watch = runCli([...args, "--watch"], options);
    expect(watch.code).toBe(2);
    expect(watch.err).toContain("watch requires local code roots");
    await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("remote_mcp") });
    try {
      const result = await callTool("index_code", { paths: [url], ref: "v1" });
      expect(result.isError).not.toBe(true);
      expect(result.result).toMatchObject({ roots: ["sample"], counts: { added: 1 } });
      const entity = await callTool("get_entity", { id: "function:sample/app.py:first" });
      expect(entity.result).toMatchObject({ name: "first" });
    } finally {
      await close();
    }
  });

  it("cleans shallow remote checkouts after success and indexing errors", async () => {
    for (const fail of [false, true]) {
      let checkout = "";
      try {
        await withRoots([url], "v1", async (paths, names) => {
          checkout = paths[0]!;
          expect(names.get(checkout)).toBe("sample");
          expect(git(checkout, "rev-list", "--count", "HEAD")).toBe("1");
          expect(git(checkout, "rev-parse", "--is-shallow-repository")).toBe("true");
          if (fail) throw new Error("index failed");
        });
      } catch (error) {
        expect(fail).toBe(true);
        expect((error as Error).message).toBe("index failed");
      }
      expect(checkout).not.toBe("");
      expect(existsSync(checkout)).toBe(false);
    }
  });

  it("codes fetch and missing git failures without leaking credentials", async () => {
    await expect(open().code.index(url, { ref: "missing" })).rejects.toMatchObject({
      code: "invalid_argument",
      field: "roots",
    });
    vi.stubEnv("PATH", "");
    try {
      await expect(open().code.index("https://user:secret@example.test/repo.git")).rejects.toMatchObject({
        code: "invalid_argument",
        field: "roots",
        message: "cannot fetch remote code root; install git and check the repository, ref, and git access",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("preserves remote MCP roots and keeps local containment", () => {
    expect(codeRoots([url])).toEqual([pathToFileURL(realpathSync(root)).href]);
    expect(() => codeRoots([".."])).toThrow();
    expect(codeRoots([url], "sync_folder")).not.toEqual([url]);
  });

  it("times out a fetch from a host that accepts and never replies", async () => {
    const held: Socket[] = [];
    const server = createServer((socket) => held.push(socket));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as { port: number };
    const started = Date.now();
    try {
      await expect(withRoots([`http://127.0.0.1:${port}/sample.git`], null, async () => 0, 1)).rejects.toMatchObject({
        code: "invalid_argument",
        field: "roots",
        message:
          "cannot fetch remote code root: git did not finish within 1 seconds; check that the host is reachable " +
          "and serves the repository",
      });
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally {
      for (const socket of held) socket.destroy();
      await new Promise((done) => server.close(done));
    }
  });
}

it("applies one windows drive rule to file URL paths on any platform", () => {
  expect(fileUrlPath("/C:/repo", true)).toBe("C:\\repo");
  expect(fileUrlPath("/C%3A/repo", true)).toBe("C:\\repo");
  expect(fileUrlPath("/C|/repo", true)).toBe("C:\\repo");
  expect(fileUrlPath("/c:/repo", true)).toBe("c:\\repo");
  expect(fileUrlPath("/C:/repo%20x", true)).toBe("C:\\repo x");
  expect(fileUrlPath("/C%3A", true)).toBe("C:");
  for (const path of ["/home/user/repo", "/C/repo", "/1:/repo", "/CC:/repo", "/C|repo", "/C:/%FF"]) {
    expect(() => fileUrlPath(path, true)).toThrow();
  }
  expect(fileUrlPath("/home/user/repo", false)).toBe("/home/user/repo");
  expect(fileUrlPath("/C:/repo", false)).toBe("/C:/repo");
});

await forEachStore("remote code", suite);
