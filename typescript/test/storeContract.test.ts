import { expect, it, vi } from "vitest";
import { SQLiteStore } from "../src/index.js";
import { toIso } from "../src/internal/time.js";
import { FakeLLM, resetClock, scrubTimes, storeContract } from "../src/testing.js";
import { forEachStore, freshGraphs, KUZU_SPEC } from "./helpers.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");
const graph = freshGraphs(KUZU_SPEC, "testing");

await forEachStore("store contract", (spec) => {
  for (const [name, check] of Object.entries(storeContract(spec.make))) it(name, check);
});

it("FakeLLM feeds prepared replies to extraction", async () => {
  const llm = new FakeLLM({ entities: [{ type: "Person", name: "Ann" }] });
  const result = await graph({ llm }).insert.text("Ann is here.");
  expect(result.entities.map((e) => e.id)).toEqual(["person:ann"]);
  expect(llm.calls).toHaveLength(4);
  expect(llm.calls.every((call) => call.user.includes("Ann is here."))).toBe(true);
});

it("scrubTimes replaces only wall-clock fields that have a value", async () => {
  const [ann] = scrubTimes([await graph().entities.create("Ann", "Person")]) as Record<string, unknown>[];
  expect([ann?.created_at, ann?.updated_at]).toEqual(["<time>", "<time>"]);
  expect([ann?.relevance_at, ann?.name]).toEqual([null, "Ann"]);
});

it("resetClock gives a frozen clock the same times", async () => {
  vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z"), toFake: ["Date", "performance"] });
  try {
    const ann = async () => toIso((await graph().entities.create("Ann", "Person")).created_at);
    resetClock();
    const [first, second] = [await ann(), await ann()];
    resetClock();
    expect([first === second, await ann()]).toEqual([false, first]);
  } finally {
    vi.useRealTimers();
  }
});

it.skipIf(sqlite === undefined)("fails a store that breaks the contract", async () => {
  class Forgetful extends SQLiteStore {
    override async deleteNodes(): Promise<void> {}
  }
  const broken = storeContract(() => new Forgetful(":memory:"));
  await expect(broken.deletes_remove_only_the_named_nodes()).rejects.toThrow(/Expected values to be strictly/);
});
