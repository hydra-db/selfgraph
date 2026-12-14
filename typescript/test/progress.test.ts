import { describe, expect, it, vi } from "vitest";
import type { z } from "zod";

import { main } from "../src/cli.js";
import type { LLMClient } from "../src/protocols.js";
import { tempKuzu } from "./helpers.js";

const { fakeLlm, stalls } = vi.hoisted(() => ({
  stalls: { relations: false },
  fakeLlm: {
    async generate<T>({ output }: { system: string; user: string; output: z.ZodType<T> }): Promise<T> {
      const [key] = Object.keys((output as unknown as z.ZodObject).shape);
      if (key === "relations" && stalls.relations) throw new Error("relations call timed out");
      const items = key === "entities" ? [{ type: "Person", name: "Alice", aliases: null }] : [];
      return { [key!]: items } as T;
    },
  } satisfies LLMClient,
}));

vi.mock("../src/runtime.js", async (original) => ({
  ...(await original<typeof import("../src/runtime.js")>()),
  buildLlm: () => fakeLlm,
}));

const uri = tempKuzu("sg-progress-");

/**
 * Run the CLI with stdout silenced and stderr captured.
 *
 * @param argv (string[]): the CLI arguments.
 * @return (Promise<[number, string]>): the exit code and everything written to stderr.
 */
async function run(argv: string[]): Promise<[number, string]> {
  const err: string[] = [];
  const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => err.push(String(chunk)) > 0);
  const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
    const done = args.find((a) => typeof a === "function") as (() => void) | undefined;
    done?.();
    return true;
  });
  try {
    return [await main(argv), err.join("")];
  } finally {
    errSpy.mockRestore();
    outSpy.mockRestore();
  }
}

describe("insert progress", () => {
  it("prints extracting chunk N/M on stderr for a multi-chunk LLM insert from the CLI", async () => {
    const text = Array(600).fill("Alice met Bob near the old river bridge at dawn.").join(" ");
    const [code, err] = await run(["--store", "kuzu", "--uri", uri, "insert", "text", text]);
    expect(code).toBe(0);
    expect(err).toContain("selfgraph: extracting chunk 1/");
    expect(err).toContain("selfgraph: extracting chunk 2/");
  });

  it("prints a failed extraction call once", async () => {
    stalls.relations = true;
    try {
      const [code, err] = await run(["--store", "kuzu", "--uri", uri, "insert", "text", "Alice prefers HydraDB."]);
      expect(code).toBe(0);
      expect(err.split("extraction_partial_failure: relations extraction failed")).toHaveLength(2);
    } finally {
      stalls.relations = false;
    }
  });
});
