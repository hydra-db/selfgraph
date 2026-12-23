import { existsSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const ROOT = new URL("..", import.meta.url).pathname;
const LISTED = readFileSync(`${ROOT}test/noStoreFiles.txt`, "utf8").split("\n").filter(Boolean);
const STORE_NAMES =
  /forEachStore|selectedStores|STORE_SPECS|SELFGRAPH_TEST_STORES|reachable\(|conformance\/helpers|freshGraphs\((?!ownKuzu\(\)|KUZU_SPEC)/g;

describe("files the backend jobs skip", () => {
  it.each(LISTED)("%s never reads the selected test store", (path) => {
    expect(existsSync(`${ROOT}${path}`)).toBe(true);
    expect(readFileSync(`${ROOT}${path}`, "utf8").match(STORE_NAMES)).toBeNull();
  });

  it("keeps the list sorted and unique", () => {
    expect(LISTED).toEqual([...new Set(LISTED)].sort());
  });
});
