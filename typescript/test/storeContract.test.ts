import { expect, it } from "vitest";
import { SQLiteStore } from "../src/index.js";
import { storeContract } from "../src/testing.js";
import { forEachStore } from "./helpers.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");

await forEachStore("store contract", (spec) => {
  for (const [name, check] of Object.entries(storeContract(spec.make))) it(name, check);
});

it.skipIf(sqlite === undefined)("fails a store that breaks the contract", async () => {
  class Forgetful extends SQLiteStore {
    override async deleteNodes(): Promise<void> {}
  }
  const broken = storeContract(() => new Forgetful(":memory:"));
  await expect(broken.deletes_remove_only_the_named_nodes()).rejects.toThrow(/Expected values to be strictly/);
});
