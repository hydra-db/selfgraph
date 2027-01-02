import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { readJson, readText } from "../src/runtime.js";
import { tempDir } from "./helpers.js";

const dir = tempDir("sg-read-bom-");

describe("a leading byte order mark", () => {
  it("is dropped when a JSON file is read", () => {
    const path = join(dir, "facts.json");
    writeFileSync(path, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"entities": []}')]));

    expect(readText(path)).toBe('{"entities": []}');
    expect(readJson(path)).toEqual({ entities: [] });
  });
});
