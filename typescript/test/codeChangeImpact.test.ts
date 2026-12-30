import { execFileSync } from "node:child_process";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it } from "vitest";

import { gitDiff } from "../src/code/changes.js";
import { tempDir } from "./helpers.js";

it("honours the user's global safe.directory when it runs git diff", () => {
  const repo = tempDir("sg-change-impact-owner-");
  const home = tempDir("sg-change-impact-home-");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.email=dev@example.com", "-c", "user.name=dev", ...args], { cwd: repo });
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "stats.py"), "def total(xs):\n    return sum(xs)\n");
  git("add", ".");
  git("commit", "-qm", "init");
  writeFileSync(join(repo, "stats.py"), "def total(xs):\n    return sum(x for x in xs if x)\n");
  git("commit", "-qam", "skip None");
  writeFileSync(join(home, ".gitconfig"), `[safe]\n\tdirectory = ${realpathSync(repo).replaceAll("\\", "/")}\n`);
  const names = [
    "HOME",
    "GIT_TEST_ASSUME_DIFFERENT_OWNER",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
    "XDG_CONFIG_HOME",
  ];
  const saved = names.map((name) => process.env[name]);
  for (const name of names.slice(2)) delete process.env[name];
  process.env.HOME = home;
  process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
  try {
    expect(gitDiff("HEAD~1...HEAD", "diff", repo)).toContain("+    return sum(x for x in xs if x)");
  } finally {
    names.forEach((name, i) => {
      const value = saved[i];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    });
  }
});
