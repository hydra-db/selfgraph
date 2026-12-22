import { expect, it, vi } from "vitest";
import { KuzuStore, SelfGraph } from "../src/index.js";
import type { Props } from "../src/protocols.js";

it("an independent read does not rotate the connection during an active pinned read", async () => {
  const store = new KuzuStore(":memory:", { max_db_size: 1 << 30, buffer_pool_size: 64 << 20 });
  const graph = new SelfGraph(store, { resolver: "exact" });
  try {
    await graph.insert.facts({
      entities: [
        { type: "T", name: "a" },
        { type: "T", name: "b" },
      ],
    });
    const internal = store as unknown as {
      statements: number;
      connect: () => unknown;
      executeQuery: (query: string, params?: Props | null, raw?: boolean) => Promise<unknown>;
    };
    const connect = vi.spyOn(internal, "connect");
    internal.statements = 499;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const paused = new Promise<void>((resolve) => (reached = resolve));
    const original = internal.executeQuery.bind(internal);
    let gated = false;
    vi.spyOn(internal, "executeQuery").mockImplementation(async (query, params, raw) => {
      const result = await original(query, params, raw);
      if (!gated && internal.statements >= 500) {
        gated = true;
        reached();
        await gate;
      }
      return result;
    });
    const walk = graph.neighbors("t:a");
    await paused;
    await store.getNode("default", "Entity", "t:b");
    expect(connect).not.toHaveBeenCalled();
    release();
    expect((await walk).start.id).toBe("t:a");
    expect(connect).not.toHaveBeenCalled();
  } finally {
    await graph.close();
  }
});
