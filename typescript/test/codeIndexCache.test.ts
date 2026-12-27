import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as cache from "../src/code/cache.js";
import { limitsOf, walk } from "../src/code/files.js";
import * as parse from "../src/code/parse.js";
import { SelfGraph, SQLiteStore } from "../src/index.js";
import { L_CODE_INDEX } from "../src/labels.js";
import { forEachStore, freshGraphs, type StoreSpec, tempDir } from "./helpers.js";

function tree(root: string, files: Record<string, string>): string {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const spyParse = () => vi.spyOn(parse, "parseFile");
type PairCtx = { repo: string; db: string; g1: SelfGraph; g2: SelfGraph; spy: ReturnType<typeof spyParse> };

async function withPair(tag: string, files: Record<string, string>, fn: (ctx: PairCtx) => Promise<void>) {
  const dir = tempDir(`sg-code-${tag}-`);
  const repo = tree(join(dir, "r"), files);
  const db = join(dir, "db", "g.sqlite");
  mkdirSync(dirname(db), { recursive: true });
  const g1 = new SelfGraph(new SQLiteStore(db), { namespace: tag, schema: { entities: [{ name: "Note" }] } });
  const g2 = new SelfGraph(new SQLiteStore(db), { namespace: tag });
  const spy = spyParse();
  try {
    await fn({ repo, db, g1, g2, spy });
  } finally {
    vi.restoreAllMocks();
    await g2.close();
    await g1.close();
  }
}

const sqlite = process.getBuiltinModule?.("node:sqlite");
const st = (r: { files: { path: string; status: string }[] }) =>
  Object.fromEntries(r.files.map((f) => [f.path, f.status]));
const hasTaken = (r: { skipped: { path: string; reason: string }[] }) =>
  r.skipped.some((s) => s.path === "note.py" && s.reason === "source_taken");

describe.skipIf(!parse.available("python") || sqlite === undefined)("code index unchanged cache", () => {
  it("skips parsing, stores state inside SQLite without sidecars, matches full run, and invalidates on external writes", () => {
    const src = {
      "a.py": "def h(x):\n    return x + 1\n",
      "b.py": "from a import h\n\ndef m():\n    return h(2)\n",
      "doc.txt": "x\n",
    };
    return withPair("cb", src, async ({ repo, db, g1, g2, spy }) => {
      const first = await g1.code.index(repo);
      expect(spy.mock.calls.map(([s]) => s.source_id).sort()).toEqual(["a.py", "b.py"]);
      expect(first.files.map((f) => f.status)).toEqual(["added", "added"]);
      const names = readdirSync(dirname(db));
      expect(names.every((n) => ["g.sqlite", "g.sqlite-wal", "g.sqlite-shm"].includes(n))).toBe(true);
      const node = await g1.store.getNode(g1.namespace, L_CODE_INDEX, L_CODE_INDEX);
      expect(typeof node?.hash === "string" && node.hash.length === 64).toBe(true);
      spy.mockClear();
      const cached = await g1.code.index(repo);
      expect([await g2.code.index(repo), spy.mock.calls.length]).toEqual([cached, 0]);
      const allIds = (await g1.store.matchNodes(g1.namespace, L_CODE_INDEX)).map((r) => String(r.id));
      await g1.store.deleteNodes(g1.namespace, L_CODE_INDEX, allIds);
      const full = await g1.code.index(repo);
      expect([spy.mock.calls.map(([s]) => s.source_id).sort(), cached]).toEqual([["a.py", "b.py"], full]);
      for (const act of [() => g2.entities.create("n", "Note"), () => g2.sources.retire("a.py")]) {
        spy.mockClear();
        await act();
        await g1.code.index(repo);
        expect(spy).toHaveBeenCalledTimes(2);
      }
      expect(await g1.entities.get("file:a.py")).not.toBeNull();
      const rows = await g1.exportSnapshot();
      expect(rows.every((r) => !(r.kind === "node" && r.label === L_CODE_INDEX))).toBe(true);
      expect((await g1.dropNamespace()).nodes).toBe(rows.filter((r) => r.kind === "node").length);
      expect(await g1.store.getNode(g1.namespace, L_CODE_INDEX, L_CODE_INDEX)).toBeNull();
    });
  });

  it("rejects stale cache after concurrent retirement and torn chunk reads", () => {
    const files: Record<string, string> = { "a.py": "def fa():\n    return 1\n", "b.py": "def fb():\n    return 2\n" };
    for (let i = 0; i < 200; i++) files[`s_${String(i).padStart(3, "0")}_${"x".repeat(100)}.txt`] = "0";
    return withPair("cr", files, async ({ repo, g1, g2, spy }) => {
      const realSave = cache.saveCache;
      vi.spyOn(cache, "saveCache").mockImplementationOnce(async (...args) => {
        await g2.sources.retire("a.py");
        return realSave(...args);
      });
      await g1.code.index(repo);
      expect(await g1.store.getNode(g1.namespace, L_CODE_INDEX, L_CODE_INDEX)).toBeNull();
      spy.mockClear();
      await g1.code.index(repo);
      expect([spy.mock.calls.length, (await g1.entities.get("file:a.py")) !== null]).toEqual([2, true]);
      writeFileSync(join(repo, "a.py"), "def fa():\n    return 10\n");
      writeFileSync(join(repo, "b.py"), "def fb():\n    return 20\n");
      const realTx = g1.store.transaction.bind(g1.store);
      vi.spyOn(g1.store, "transaction").mockImplementationOnce(async (fn) => {
        const res = await realTx(fn);
        await g2.sources.retire("a.py");
        return res;
      });
      await g1.code.index(repo);
      spy.mockClear();
      await g1.code.index(repo);
      expect([spy.mock.calls.length, (await g1.entities.get("file:a.py")) !== null]).toEqual([2, true]);
      await g1.code.index(repo, { ignore: ["b.py"], remove_missing: false });
      const head = await g1.store.getNode(g1.namespace, L_CODE_INDEX, L_CODE_INDEX);
      expect(typeof head?.chunks === "number" && head.chunks >= 2).toBe(true);
      const realMatch = g1.store.matchNodes.bind(g1.store);
      const matchSpy = vi.spyOn(g1.store, "matchNodes").mockImplementation(async (ns, label, opts) => {
        if (label === L_CODE_INDEX) {
          matchSpy.mockRestore();
          await g2.code.index(repo, { ignore: ["a.py"], remove_missing: false });
          spy.mockClear();
        }
        return realMatch(ns, label, opts);
      });
      spy.mockClear();
      const res = await g1.code.index(repo, { ignore: ["b.py"], remove_missing: false });
      expect([spy.mock.calls.map(([s]) => s.source_id), res.files.map((f) => f.path)]).toEqual([["a.py"], ["a.py"]]);
    });
  });
});

if (parse.available("python")) {
  await forEachStore("code index cache invalidation", (spec: StoreSpec) => {
    const open = freshGraphs(spec, "code_cache");
    it("invalidates on file, config, ignore, version, grammar, remove_missing, partial, taken, limits, and git changes", async () => {
      const dir = tempDir(`sg-code-cache-${spec.name}-`);
      const base = {
        "a.py": "def one():\n    return 1\n",
        "b.py": "def two():\n    return 2\n",
        "tsconfig.json": '{"a": 1}\n',
      };
      const repo = tree(join(dir, "m"), base);
      const g = open();
      const spy = vi.spyOn(parse, "parseFile");
      const realAvail = parse.available;
      const aSpy = vi.spyOn(parse, "available");
      const idx = async (opts?: Parameters<typeof g.code.index>[1], c = g, r = repo) => {
        spy.mockClear();
        return [await c.code.index(r, opts), spy.mock.calls.length] as const;
      };
      try {
        await g.code.index(repo);
        const [u, n0] = await idx();
        expect([u.totals.files.unchanged, n0]).toEqual([2, 0]);
        await expect(g.code.index(repo, { limits: { entities: 1 } })).rejects.toThrow("code index exceeds 1 entities");
        expect(spy).not.toHaveBeenCalled();

        writeFileSync(join(repo, "a.py"), "def one():\n    return 10\n");
        const [ed, n1] = await idx();
        expect([n1, st(ed), (await idx())[1]]).toEqual([2, { "a.py": "updated", "b.py": "unchanged" }, 0]);
        writeFileSync(join(repo, "tsconfig.json"), '{"a": 2}\n');
        expect((await idx())[1]).toBe(2);
        writeFileSync(join(repo, ".gitignore"), "*.log\n");
        expect((await idx())[1]).toBe(2);
        expect([(await idx({ ignore: ["b.py"] }))[1], (await idx({ ignore: ["b.py"] }))[1]]).toEqual([1, 0]);
        writeFileSync(join(repo, "c.py"), "def three():\n    return 3\n");
        expect((await idx())[1]).toBe(3);
        rmSync(join(repo, "c.py"));
        expect((await idx({ remove_missing: false }))[1]).toBe(2);
        const [rem, nRem] = await idx({ remove_missing: true });
        expect([nRem, st(rem)]).toEqual([2, { "a.py": "unchanged", "b.py": "unchanged", "c.py": "removed" }]);
        writeFileSync(join(repo, "note.py"), "def taken():\n    return 0\n");
        expect((await idx())[1]).toBe(3);
        await g.insert.facts({ entities: [{ type: "Note", name: "N" }], relations: [] }, { source_id: "note.py" });
        const [t1, nt1] = await idx();
        expect([nt1, hasTaken(t1), await idx()]).toEqual([3, true, [t1, 0]]);
        rmSync(join(repo, "note.py"));
        const [td, ntd] = await idx({ remove_missing: true });
        expect([ntd, hasTaken(td), await idx({ remove_missing: true })]).toEqual([2, true, [td, 0]]);
        if (realAvail("javascript")) {
          writeFileSync(join(repo, "ctx.js"), "export function help() { return 1; }\n");
          await idx();
          const [p1, np1] = await idx({ languages: ["python"] });
          expect([np1 > 0, await idx({ languages: ["python"] })]).toEqual([true, [p1, 0]]);
        }
        const wOpts = { languages: null, patterns: [], limits: limitsOf(null), available: realAvail };
        const walked = await walk([repo], [""], wOpts);
        const grams = cache.grammarVersions(realAvail);
        const h1 = cache.indexHash({ version: "0.4.0", grammars: grams }, walked, []);
        expect(h1).not.toBe(cache.indexHash({ version: "9.9.9", grammars: grams }, walked, []));
        aSpy.mockImplementation((lang) => lang === "python");
        expect((await idx())[1]).toBeGreaterThan(0);
        aSpy.mockImplementation(realAvail);
        const gr = tree(join(dir, "git"), { "a.py": "def v1():\n    pass\n" });
        const gArgs = ["-c", "user.email=a@b", "-c", "user.name=a", "-C", gr];
        const git = (...a: string[]) => execFileSync("git", [...gArgs, ...a], { encoding: "utf8" }).trim();
        git("init", "-q", "-b", "main");
        git("add", ".");
        git("commit", "-qm", "v1");
        writeFileSync(join(gr, "a.py"), "def v2():\n    pass\n");
        const gg = open();
        expect([(await idx(undefined, gg, gr))[1], (await idx(undefined, gg, gr))[1]]).toEqual([1, 0]);
        git("add", ".");
        git("commit", "-qm", "v2");
        const sha = git("rev-parse", "HEAD");
        expect([(await idx(undefined, gg, gr))[1], (await idx(undefined, gg, gr))[1]]).toEqual([1, 0]);
        vi.spyOn(process, "cwd").mockReturnValue(gr);
        const nb = await gg.neighbors("file:a.py", { direction: "out", at_commit: sha });
        expect(nb.neighbors.map((n) => n.entity.id)).toEqual(["function:a.py:v2"]);
      } finally {
        vi.restoreAllMocks();
      }
    });
  });
}
