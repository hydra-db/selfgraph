import { afterEach, expect, it, vi } from "vitest";
import { type GraphPrimitives, SelfGraph, SQLiteStore } from "../src/index.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");

afterEach(() => {
  vi.useRealTimers();
});

/**
 * Build a graph whose every write waits inside its open transaction until the returned gate opens.
 *
 * @return ({ g: SelfGraph; entered: Promise<void>; open: () => void }): the graph, a promise kept once a write is inside, and the gate.
 */
async function gated(): Promise<{ g: SelfGraph; entered: Promise<void>; open: () => void }> {
  const store = new SQLiteStore(":memory:");
  const g = new SelfGraph(store);
  await g.initialize();
  let inside!: () => void;
  let open!: () => void;
  const entered = new Promise<void>((resolve) => {
    inside = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const transaction = store.transaction.bind(store);
  store.transaction = <T>(fn: (tx: GraphPrimitives) => Promise<T>) =>
    transaction(async (tx) => {
      inside();
      await gate;
      return fn(tx);
    });
  return { g, entered, open };
}

it.skipIf(sqlite === undefined)("close waits for a running write", async () => {
  const { g, entered, open } = await gated();
  const write = g.entities.create("Ann", "Person");
  await entered;
  let closed = false;
  const closing = g.close().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(closed).toBe(false);
  open();
  await closing;
  expect((await write).name).toBe("Ann");
});

it.skipIf(sqlite === undefined)("close past the wait fails the write as graph_closed", async () => {
  const { g, entered, open } = await gated();
  const write = g.entities.create("Ann", "Person");
  const outcome = write.catch((exc: unknown) => exc);
  await entered;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const closing = g.close();
  await vi.advanceTimersByTimeAsync(30_000);
  await closing;
  open();
  expect(await outcome).toMatchObject({
    code: "graph_closed",
    message:
      "this SelfGraph was closed while a write was running and the write did not finish; " +
      "run it again on a new SelfGraph",
  });
});
