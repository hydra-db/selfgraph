import { relative } from "node:path";

import { beforeEach } from "vitest";

const ROOT = new URL("..", import.meta.url).pathname;
const PARTS: Record<string, string> = JSON.parse(process.env.SELFGRAPH_TEST_PARTS || "{}");

interface Task {
  type: string;
  tasks?: Task[];
}

/**
 * Every test under a suite or file, in the order vitest collected them.
 *
 * @param suite (Task): the suite or file.
 * @return (Task[]): its tests.
 */
function testsOf(suite: Task): Task[] {
  return (suite.tasks ?? []).flatMap((task) => (task.type === "suite" ? testsOf(task) : [task]));
}

beforeEach((ctx) => {
  const part = PARTS[relative(ROOT, ctx.task.file.filepath)];
  if (!part) return;
  const [index, total] = part.split("/").map(Number) as [number, number];
  if (testsOf(ctx.task.file).indexOf(ctx.task) % total !== index - 1) ctx.skip();
});
