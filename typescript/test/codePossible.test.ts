import { readdirSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { parseFile } from "../src/code/parse.js";
import { resolve } from "../src/code/resolve.js";

const FIXTURE = fileURLToPath(new URL("../../tests/fixtures/code-may-call", import.meta.url));
const LANGUAGES: Record<string, string> = {
  ".ts": "typescript",
  ".js": "javascript",
  ".c": "c",
  ".h": "c",
  ".cc": "cpp",
};
const LINKS = [
  "bus.ts:fire -> handlers.ts:onHub event",
  "bus.ts:fire -> handlers.ts:onSave event",
  "bus.ts:fire -> handlers.ts:onSaveOnce event",
  "bus.ts:fireLoop -> handlers.ts:onHub event",
  "bus.ts:fireLoop -> handlers.ts:onSave event",
  "bus.ts:fireLoop -> handlers.ts:onSaveOnce event",
  "bus.ts:fireOther -> handlers.ts:onOther event",
  "bus.ts:fireSwitch -> bus.ts:inLoop event",
  "bus.ts:fireSwitch -> handlers.ts:onOther event",
  "bus.ts:fireVarLoop -> bus.ts:inVarLoop event",
  "handlers.ts:fireRemote -> handlers.ts:onRemote event",
  "ops.cc:File.read -> ops.cc:do_read field",
  "ops.cc:File.write -> ops.cc:do_write field",
  "ops.cc:run_lambda -> ops.cc:do_read field",
  "private.c:run_private -> private.c:hidden field",
  "run.c:run -> table.c:add field",
  "run.c:run -> table.c:late field",
  "run.c:run -> table.c:sub field",
  "run.c:run_cast -> table.c:add field",
  "run.c:run_cast -> table.c:late field",
  "run.c:run_cast -> table.c:sub field",
  "run.c:run_other -> run.c:other field",
  "run.c:run_shadowed -> run.c:other field",
  "run.c:run_step -> table.c:first field",
  "run.c:run_step -> table.c:second field",
  "run.c:run_undo -> run.c:swap field",
  "run.c:run_undo -> table.c:undo_add field",
  "service.js:Base.fire -> service.js:Base.onBase event",
  "service.js:Base.fire -> service.js:Job.onDone event",
  "service.js:Job.finish -> service.js:Base.onBase event",
  "service.js:Job.finish -> service.js:Job.onDone event",
  "service.js:Job.finishOwn -> service.js:Job.onOwn event",
  "service.js:ReportJob.finish -> service.js:Base.onBase event",
  "service.js:finishJob -> service.js:Base.onBase event",
  "service.js:finishJob -> service.js:Job.onDone event",
  "table.c:run_guard -> table.c:late field",
  "table.c:run_plugin -> table.c:plug field",
];

async function possible(root: string): Promise<[string[], string[]]> {
  const paths = (readdirSync(root, { recursive: true }) as string[])
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => LANGUAGES[extname(path)])
    .sort();
  const files = [];
  for (const path of paths) {
    const text = readFileSync(join(root, path), "utf8");
    const model = await parseFile({ root: 0, path, source_id: path, language: LANGUAGES[extname(path)]!, text });
    model.id = path;
    for (const d of model.declarations) d.id = `${basename(path)}:${d.qualified}`;
    files.push(model);
  }
  const edges = resolve({ roots: [root], files }).filter((e) => e.type === "MAY_CALL");
  const notices = files.flatMap((f) => f.notices).filter((n) => n.code === "possible_calls_cut");
  return [edges.map((e) => `${e.from_id} -> ${e.to_id} ${e.resolution}`).sort(), notices.map((n) => n.message)];
}

describe("calls through event names and struct fields", () => {
  it("links the trigger to what is registered on the same emitter or struct type", async () => {
    expect(await possible(FIXTURE)).toEqual([LINKS, []]);
  });
});
