import { ValidationError } from "./errors.js";
import { contextPayload } from "./internal/payload.js";
import type { ContextData, ContextLabel, ContextRecord } from "./models.js";

export const CONTEXT_FORMATS = ["prompt", "compact", "markdown", "json"] as const;
export type ContextFormat = (typeof CONTEXT_FORMATS)[number];
export type ContextRenderer = (data: ContextData) => string;

const MARKERS: Record<ContextLabel, string> = { certified: " [certified]", via_hub: " (via hub)" };

/** Check the context selector. @param value (unknown): format name or renderer. @return (void): throws on invalid input. */
export function validateContextFormat(value: unknown): void {
  if (typeof value !== "function" && !CONTEXT_FORMATS.some((name) => name === value)) {
    throw new ValidationError(`context_format must be one of ${CONTEXT_FORMATS.join(", ")} or a renderer`, {
      field: "context_format",
    });
  }
}

/** Render a prompt record. @param record (ContextRecord): source or graph record. @param n (number | null): citation number. @param multiline (boolean): retain source line boundaries. @return (string): framed text. */
export function promptLine(record: ContextRecord, n: number | null, multiline = true): string {
  let header = record.kind === "passage" ? "SOURCE" : "GRAPH";
  header += record.labels.map((label) => MARKERS[label]).join("");
  if (n !== null) header += ` #${n}`;
  if (record.kind === "passage" && multiline) return contextPayload(record.text, header);
  return `${header} | ${contextPayload(record.text)}`;
}

function markdownLine(record: ContextRecord): string {
  const text = promptLine(record, record.n, false);
  let width = 1;
  for (const [run] of text.matchAll(/`+/g)) width = Math.max(width, run.length + 1);
  const fence = "`".repeat(width);
  return `- ${fence} ${text} ${fence}`;
}

/** Render admitted context. @param format (ContextFormat | ContextRenderer): chosen renderer. @param data (ContextData): subgraph and admitted records. @param prompt (string): cached budgeted prompt text. @return (string): rendered context. */
export function renderContext(format: ContextFormat | ContextRenderer, data: ContextData, prompt: string): string {
  switch (format) {
    case "prompt":
      return prompt;
    case "compact":
      return data.records.map((record) => promptLine(record, record.n, false).replaceAll("||", "\\|\\|")).join(" || ");
    case "markdown":
      return data.records.map(markdownLine).join("\n");
    case "json":
      return JSON.stringify(data.records);
    default: {
      const rendered = format(data);
      if (typeof rendered !== "string") {
        throw new ValidationError("context renderer must return a string", { field: "context_format" });
      }
      return rendered;
    }
  }
}
