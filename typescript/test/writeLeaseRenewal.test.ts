import { afterEach, expect, it, vi } from "vitest";
import { FalkorDBStore, HydraDBCloudStore } from "../src/index.js";
import { Lazy } from "../src/internal/lazy.js";

interface Gate {
  promise: Promise<void>;
  open: () => void;
}

function deferred(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

function result(rows: Record<string, unknown>[] = []) {
  return { columns: rows.length ? Object.keys(rows[0]!) : [], rows, counters: {}, warnings: [] };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function cloudStore(seen: string[], started: Gate, gate: Gate): HydraDBCloudStore {
  const store = new HydraDBCloudStore("acme", { api_key: "key", uri: "http://127.0.0.1:1" });
  Object.assign(store, {
    send: async (body: Buffer) => {
      const request = JSON.parse(body.toString()) as { query: string; params: { holder: string } };
      if (request.query.startsWith("MERGE (l:_SgLease")) {
        seen.push("take");
        return result([{ holder: request.params.holder }]);
      }
      if (request.query.includes("RETURN l.holder")) {
        seen.push("renew_start");
        started.open();
        await gate.promise;
        seen.push("renew_end");
        return result([{ holder: request.params.holder }]);
      }
      seen.push("free");
      return result();
    },
  });
  return store;
}

function falkorStore(seen: string[], started: Gate, gate: Gate): FalkorDBStore {
  const sendCommand = async (args: string[]) => {
    const [command, script = ""] = args;
    if (command === "SET") {
      seen.push("take");
      return "OK";
    }
    if (script.includes("del")) {
      seen.push("free");
      return 1;
    }
    seen.push("renew_start");
    started.open();
    await gate.promise;
    seen.push("renew_end");
    return 1;
  };
  return Object.assign(new FalkorDBStore(), {
    lease: new Lazy(async () => ({ sendCommand })),
  });
}

afterEach(() => {
  vi.useRealTimers();
});

const LEASES = [
  ["HydraDB Cloud", cloudStore, 10_000, 30_000],
  ["FalkorDB", falkorStore, 3_334, 10_000],
] as const;

it.each(LEASES)("drains a %s renewal before releasing its write lease", async (_, makeStore, renewal) => {
  const seen: string[] = [];
  const started = deferred();
  const gate = deferred();
  const store = makeStore(seen, started, gate);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const write = store.holdWriters(async () => {
      vi.advanceTimersByTime(renewal);
      await started.promise;
    });
    await started.promise;
    await flush();
    gate.open();
    await write;
    expect(seen).toEqual(["take", "renew_start", "renew_end", "free"]);
  } finally {
    gate.open();
    vi.useRealTimers();
  }
});

it.each(LEASES)(
  "releases a %s lease after one lease term when its renewal stalls",
  async (_, makeStore, renewal, term) => {
    const seen: string[] = [];
    const started = deferred();
    const gate = deferred();
    const store = makeStore(seen, started, gate);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
    try {
      let finished = false;
      const write = store
        .holdWriters(async () => {
          vi.advanceTimersByTime(renewal);
          await started.promise;
        })
        .then(() => {
          finished = true;
        });
      await started.promise;
      await flush();
      const finishedBeforeDrain = finished;
      await vi.advanceTimersByTimeAsync(term);
      await write;
      const seenBeforeRenewal = [...seen];
      gate.open();
      await flush();
      expect(finishedBeforeDrain).toBe(false);
      expect(seenBeforeRenewal).toEqual(["take", "renew_start", "free"]);
    } finally {
      gate.open();
      vi.useRealTimers();
    }
  },
);
