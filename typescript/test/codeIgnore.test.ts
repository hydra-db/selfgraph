import { describe, expect, it } from "vitest";
import { ignored, parseRules } from "../src/code/ignore.js";
import { DATA, LANGUAGES, languageFor, tables } from "../src/code/languages.js";

/**
 * Parse one ignore file and decide a single path against it.
 *
 * @param text (string): the ignore file content.
 * @param path (string): the path relative to the root.
 * @param isDir (boolean): whether the path is a directory.
 * @return (boolean): whether the path is ignored.
 */
function verdict(text: string, path: string, isDir = false): boolean {
  return ignored(parseRules(text, ""), path, isDir);
}

describe("code ignore rules", () => {
  it.each([
    ["*.log\n!keep.log", "a.log", false, true],
    ["*.log\n!keep.log", "deep/b.log", false, true],
    ["*.log\n!keep.log", "deep/keep.log", false, false],
    ["!keep.log\n*.log", "keep.log", false, true],
    ["/build", "build", true, true],
    ["/build", "src/build", true, false],
    ["src/gen", "src/gen", true, true],
    ["src/gen", "lib/src/gen", true, false],
    ["\uFEFFvendor_stuff/\n*.log", "vendor_stuff", true, true],
    ["\uFEFFvendor_stuff/\n*.log", "a.log", false, true],
    ["out/", "out", true, true],
    ["out/", "out", false, false],
    ["out/", "a/out", true, true],
    ["docs/**/*.md", "docs/a.md", false, true],
    ["docs/**/*.md", "docs/x/y/b.md", false, true],
    ["docs/**/*.md", "other/docs/a.md", false, false],
    ["**/tmp", "a/b/tmp", true, true],
    ["vendor/**", "vendor/a/b.js", false, true],
    ["vendor/**", "vendor", true, false],
    ["a/**/b", "a/b", false, true],
    ["a/**/b", "a/x/y/b", false, true],
    ["*.py", "pkg/mod.py", false, true],
    ["*", "a/b", false, true],
    ["?.py", "a.py", false, true],
    ["?.py", "ab.py", false, false],
    ["?.txt", "\u{1f600}.txt", false, true],
  ] as const)("%j against %j (dir %s) gives %s", (text, path, isDir, expected) => {
    expect(verdict(text, path, isDir)).toBe(expected);
  });

  it.each([
    ["file[0-9].txt", "file3.txt", true],
    ["file[0-9].txt", "filex.txt", false],
    ["[!a]b", "cb", true],
    ["[!a]b", "ab", false],
    ["lib[!_]*", "lib/core.py", false],
    ["lib[!_]*", "libx", true],
    ["a[--0]b", "a/b", false],
    ["[^a]b", "ab", false],
    ["[]x]", "]", true],
    ["[a-]", "-", true],
    ["[\\]]", "]", true],
    ["[a&&b]", "&", true],
    ["[ab", "[ab", true],
    ["\\#hash", "#hash", true],
    ["\\!bang", "!bang", true],
    ["a\\*b", "a*b", true],
    ["a\\*b", "axb", false],
    ["trail\\ ", "trail ", true],
    ["trail  ", "trail", true],
    ["a.b", "axb", false],
    ["(x)+", "(x)+", true],
    ["# note\n\n  \nx\r", "x", true],
    ["# note", "# note", false],
  ] as const)("class, escape or comment %j against %j gives %s", (text, path, expected) => {
    expect(verdict(text, path)).toBe(expected);
  });

  it("skips patterns that never compile", () => {
    expect(parseRules("[z-a]\n[a--b]\n/\n!\n", "")).toEqual([]);
    expect(verdict("[z-a]\nx", "x")).toBe(true);
  });

  it("applies nested rules below their base, and the last match wins", () => {
    const rules = [...parseRules("*.tmp", ""), ...parseRules("!keep.tmp\n/top.txt", "pkg")];
    expect(ignored(rules, "a.tmp", false)).toBe(true);
    expect(ignored(rules, "pkg/keep.tmp", false)).toBe(false);
    expect(ignored(rules, "keep.tmp", false)).toBe(true);
    expect(ignored(rules, "pkg/top.txt", false)).toBe(true);
    expect(ignored(rules, "pkg/sub/top.txt", false)).toBe(false);
    expect(ignored(rules, "top.txt", false)).toBe(false);
    expect(ignored(rules, "pkgx/keep.tmp", false)).toBe(true);
  });
});

describe("code language table", () => {
  it("matches the last extension, ignoring case", () => {
    expect(languageFor("app.PY")?.id).toBe("python");
    expect(languageFor("types.d.ts")?.id).toBe("typescript");
    expect(languageFor("View.TSX")?.id).toBe("tsx");
    expect(languageFor("kernel.cu")?.id).toBe("cpp");
    expect(languageFor("archive.tar.gz")).toBeNull();
    expect(languageFor(".py")).toBeNull();
    expect(languageFor("Makefile")).toBeNull();
  });

  it("follows a shared tables entry", () => {
    expect(tables("tsx")).toBe(LANGUAGES.get("typescript"));
    expect(tables("python")).toBe(LANGUAGES.get("python"));
  });

  it("pins grammars and leaves some languages without one", () => {
    expect(DATA.version).toBe(1);
    expect(LANGUAGES.size).toBe(23);
    expect(LANGUAGES.has("css")).toBe(false);
    expect([...LANGUAGES.values()].filter((spec) => spec.grammar === null).map((spec) => spec.id)).toEqual([
      "swift",
      "dart",
      "r",
      "sql",
    ]);
    expect(LANGUAGES.get("python")?.grammar?.version).toBe("0.25.0");
    for (const spec of LANGUAGES.values()) {
      if (spec.grammar) expect(spec.grammar.npm.endsWith(spec.grammar.pypi)).toBe(true);
    }
  });
});
