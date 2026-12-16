import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const locked = vi.hoisted(() => ({ code: "" }));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    readSync: (...args: Parameters<typeof real.readSync>) => {
      if (locked.code) throw Object.assign(new Error(`${locked.code}: read`), { code: locked.code });
      return real.readSync(...args);
    },
  };
});

const { isSqlite } = await import("../src/cli.js");

it.each(["EBUSY", "EACCES", "EPERM"])("reads a file that another process holds with %s as not SQLite", (code) => {
  const file = join(mkdtempSync(join(tmpdir(), "sg-locked-")), "graph.kuzu");
  writeFileSync(file, "SQLite format 3\0");
  expect(isSqlite(file)).toBe(true);
  locked.code = code;
  expect(isSqlite(file)).toBe(false);
  locked.code = "EIO";
  expect(() => isSqlite(file)).toThrow("EIO");
  locked.code = "";
});
