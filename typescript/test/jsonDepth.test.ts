import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ValidationError } from "../src/errors.js";
import { checkResultDepth } from "../src/models.js";
import { parseJson, readJson } from "../src/runtime.js";
import { tempDir } from "./helpers.js";

const dir = tempDir("sg-json-depth-");

const nested = (levels: number) => "[".repeat(levels) + "]".repeat(levels);

describe("deep JSON input", () => {
  it("uses the same depth boundary as the typed API", () => {
    expect(() => parseJson(nested(65), "")).not.toThrow();
    expect(() => parseJson(nested(66), "")).toThrow(/nested too deeply/);
  });

  it("names the field and the file the caller gave", () => {
    let field: string | undefined;
    try {
      parseJson(nested(130), " in --prop", "k");
    } catch (exc) {
      field = (exc as ValidationError).field;
    }
    expect(field).toBe("k");

    const path = join(dir, "facts.json");
    writeFileSync(path, nested(130));
    expect(() => readJson(path)).toThrow(/nested too deeply/);
  });
});

it("rejects cyclic result containers", () => {
  const array: unknown[] = [];
  array.push(array);
  const object: Record<string, unknown> = {};
  object.self = object;
  for (const value of [array, object]) expect(() => checkResultDepth([{ x: value }])).toThrow(ValidationError);
});
