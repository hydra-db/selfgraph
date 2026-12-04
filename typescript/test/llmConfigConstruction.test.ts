import { afterEach, expect, it, vi } from "vitest";

import { buildLlmClient, ExtractionError, LLMConfig, SelfGraph, SetupError, ValidationError } from "../src/index.js";
import type { GraphStore } from "../src/protocols.js";

const missing = vi.hoisted(() => ({ name: "ai" }));
vi.mock("node:module", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:module")>();
  return {
    ...original,
    createRequire: (url: Parameters<typeof original.createRequire>[0]) => {
      const require = original.createRequire(url);
      const resolve = require.resolve;
      require.resolve = Object.assign(
        (name: string) => {
          if (name === missing.name || (missing.name === "provider" && name !== "ai")) {
            throw Object.assign(new Error(`Cannot find module '${name}'`), { code: "MODULE_NOT_FOUND" });
          }
          return resolve(name);
        },
        { paths: resolve.paths },
      );
      return require;
    },
  };
});

afterEach(() => {
  missing.name = "ai";
});

it("rejects an unknown provider when the config is parsed", () => {
  expect(() => LLMConfig.parse({ provider: "nonesuch", model: "m" })).toThrow(ValidationError);
  try {
    LLMConfig.parse({ provider: "nonesuch", model: "m" });
  } catch (error) {
    expect(error).toMatchObject({ code: "invalid_setting", field: "provider" });
  }
});

it.each(["ai", "provider"])("reports missing %s as setup failure before the client or graph can run", (name) => {
  missing.name = name;
  const config = { provider: "custom", model: "m", base_url: "http://localhost:1" };
  for (const construct of [() => buildLlmClient(config), () => new SelfGraph({} as GraphStore, { llm: config })]) {
    expect(construct).toThrow(SetupError);
    try {
      construct();
    } catch (error) {
      expect(error).toMatchObject({ code: "missing_package" });
      expect(error).not.toBeInstanceOf(ExtractionError);
    }
  }
});
