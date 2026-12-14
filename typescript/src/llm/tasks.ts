import { needsLlm, ValidationError } from "../errors.js";
import type { LLMClient } from "../protocols.js";
import { LADDERS, type Level } from "../tiers.js";
import { type EmbedderArg, type LLMArg, llmConfig, resolveLlm } from "./index.js";

export const PASSES = ["entities", "relations", "preferences", "decisions"] as const;
const TASKS = [...PASSES, "resolution", "contradiction", "seeds", "rerank"] as const;
type Pass = (typeof PASSES)[number];
type Task = Exclude<(typeof TASKS)[number], Pass>;

export interface LLMTask<Model = LLMArg> {
  enabled?: boolean;
  model?: Model;
}

export type EmbeddingTask = LLMTask<EmbedderArg>;
export type LLMTasks = Partial<
  Record<Pass | "resolution" | "contradiction", LLMTask> & Record<"seeds" | "rerank", EmbeddingTask>
>;
export type ExtractionTasks = Partial<Record<Pass, LLMTask>>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate task settings. @param value (unknown) The settings. @return (LLMTasks) The checked tasks. */
export function checkLlmTasks(value: unknown): LLMTasks {
  if (value == null) return {};
  if (!isObject(value)) {
    throw new ValidationError("llm_tasks must be an object", { code: "invalid_setting", field: "llm_tasks" });
  }
  for (const [name, task] of Object.entries(value)) {
    if (!(TASKS as readonly string[]).includes(name)) {
      throw new ValidationError("llm_tasks contains an unknown task", { code: "invalid_setting", field: "llm_tasks" });
    }
    if (
      !isObject(task) ||
      Object.keys(task).some((key) => key !== "model" && key !== "enabled") ||
      ("enabled" in task && typeof task.enabled !== "boolean")
    ) {
      throw new ValidationError(
        `llm_tasks.${name} must be an object with optional enabled (boolean) and model fields`,
        { code: "invalid_setting", field: `llm_tasks.${name}` },
      );
    }
  }
  return value as LLMTasks;
}

/** Select the default tier. @param tasks (LLMTasks) Task settings. @param name (Task) The task. @param fallback (string) The preset tier. @return (string) The selected tier. */
export function taskDefault(tasks: LLMTasks, name: Task, fallback: string): string {
  return tasks[name]?.enabled === true ? LADDERS[name].at(-1)! : fallback;
}

/** Apply the task switch. @param task (LLMTask) The task options. @param cap (Level) The graph ceiling. @return (Level) The effective ceiling. */
export function taskCap(task: Pick<LLMTask, "enabled"> | undefined, cap: Level): Level {
  return cap === "max" && task?.enabled === false ? "balanced" : cap;
}

/** Resolve a task model. @param task (LLMTask) Task options. @param cap (Level) The ceiling. @param resolve (function) The adapter. @param fallback (Client | null) The graph model. @return (Client | null) The resolved model. */
export function taskModel<Model, Client>(
  task: LLMTask<Model> | undefined,
  cap: Level,
  resolve: (model: Model) => Client,
  fallback: Client | null,
): Client | null {
  if (taskCap(task, cap) !== "max") return null;
  return task?.model == null ? fallback : resolve(task.model);
}

/** Resolve a task model, filling its unset api_key and base_url from a graph LLM of the same provider. @param model (LLMArg) The task model. @param graph (LLMArg) The graph llm argument. @return (LLMClient | null) The task client, or null when the task names no model. */
export function taskLlm(model: LLMArg, graph: LLMArg): LLMClient | null {
  const own = llmConfig(model);
  const base = own === null ? null : llmConfig(graph);
  if (
    own === null ||
    base === null ||
    typeof own.provider !== "string" ||
    own.provider.toLowerCase() !== base.provider.toLowerCase()
  )
    return resolveLlm(model);
  const inherited = (["api_key", "base_url"] as const).filter((key) => own[key] == null && base[key] != null);
  return resolveLlm({ ...own, ...Object.fromEntries(inherited.map((key) => [key, base[key]])) });
}

/** Resolve extraction pass models. @param tasks (ExtractionTasks) Pass options. @param fallback (LLMClient | null) The graph LLM. @param graph (LLMArg) The graph llm argument whose api_key and base_url task models inherit. @return (Record) The active models by pass. */
export function extractionTasks(
  tasks: ExtractionTasks,
  fallback: LLMClient | null,
  graph: LLMArg = null,
): Record<Pass, LLMClient | null> {
  return Object.fromEntries(
    PASSES.map((name) => {
      const task = tasks[name];
      if (task?.enabled === false) return [name, null];
      const model = taskLlm(task?.model, graph) ?? fallback;
      if (model === null) throw needsLlm("extraction 'llm'");
      return [name, model];
    }),
  ) as Record<Pass, LLMClient | null>;
}

/** Reuse resolved pass models. @param tasks (ExtractionTasks) Pass options. @param fallback (LLMClient | null) The graph LLM. @param graph (LLMArg) The graph llm argument. @return (ExtractionTasks) Resolved pass options. */
export function resolvedPasses(
  tasks: ExtractionTasks,
  fallback: LLMClient | null,
  graph: LLMArg = null,
): ExtractionTasks {
  return Object.fromEntries(
    Object.entries(extractionTasks(tasks, fallback, graph)).map(([name, model]) => [
      name,
      { enabled: model !== null, model },
    ]),
  );
}
