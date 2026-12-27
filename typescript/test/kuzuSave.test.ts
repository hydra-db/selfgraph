import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { KuzuStore, SelfGraph } from "../src/index.js";
import { holdKuzuLock, tempKuzu } from "./helpers.js";

const SMALL = { max_db_size: 2 ** 32, buffer_pool_size: 64 << 20 };
const windows = process.platform === "win32";
const SCRIPT = `
import { existsSync, statSync } from "node:fs";
import { KuzuStore, SelfGraph } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
const path = process.argv[1];
const graph = new SelfGraph(new KuzuStore(path, { max_db_size: 2 ** 32, buffer_pool_size: 64 << 20 }));
const size = () => (existsSync(path + ".wal") ? statSync(path + ".wal").size : 0);
const fill = async (tag, count = 4) => {
  for (let i = 0; i < count; i++) await graph.entities.create(tag + i, "Note", { properties: { text: "z".repeat(60000) } });
};
const people = async () => {
  for (const name of ["Ann", "Bob", "Cy"]) await graph.entities.create(name, "Person");
  await graph.relations.create("person:ann", "KNOWS", "person:bob");
};
const links = async () => (await graph.relations.list({ limit: 1000 })).items.map((r) => r.from_entity + ">" + r.to_entity).sort();
`;

interface Saver {
  reopen(): Promise<void>;
}

interface Internal {
  leases: number;
  save(saver: Saver): Promise<void>;
  connect(): unknown;
}

const internal = (graph: SelfGraph) => graph.store as unknown as Internal;

function child(path: string, body: string) {
  return spawnSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", SCRIPT + body, path], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    timeout: 110_000,
  });
}

async function write(graph: SelfGraph, tag: string, count = 4, size = 60000): Promise<void> {
  for (let i = 0; i < count; i++) {
    await graph.entities.create(`${tag}${i}`, "Note", { properties: { text: "z".repeat(size) } });
  }
}

it("does not crash after a relation is added and deleted between two saves", () => {
  const done = child(
    tempKuzu("save-crash-"),
    `await people();
await fill("a");
const added = await graph.relations.create("person:ann", "LIKES", "person:cy");
await graph.relations.delete(added.id);
await fill("b");
globalThis.gc();
console.log(await links());
await graph.relations.create("person:bob", "KNOWS", "person:cy");
await fill("c");
console.log(await links());
await graph.close();`,
  );
  expect(done).toMatchObject({ status: 0, signal: null, stderr: "" });
  expect(done.stdout).toBe("[ 'person:ann>person:bob' ]\n[ 'person:ann>person:bob', 'person:bob>person:cy' ]\n");
});

it("does not crash the next read after a raw checkpoint", () => {
  const done = child(
    tempKuzu("save-raw-"),
    `await people();
await graph.runCypher("CHECKPOINT");
const added = await graph.relations.create("person:ann", "LIKES", "person:cy");
await graph.relations.delete(added.id);
await graph.runCypher("CHECKPOINT");
console.log(await links());
await graph.close();`,
  );
  expect(done).toMatchObject({ status: 0, signal: null, stderr: "" });
  expect(done.stdout).toBe("[ 'person:ann>person:bob' ]\n");
});

it("keeps random relation changes equal to a map and the log small", () => {
  const done = child(
    tempKuzu("save-random-"),
    `let seed = 1857;
let saves = 0;
const save = graph.store.save;
graph.store.save = (saver) => save.call(graph.store, saver).finally(() => (saves += 1));
const pick = (n) => (seed = (seed * 48271) % 2147483647) % n;
await graph.insert.facts({ entities: Array.from({ length: 12 }, (_, i) => ({ type: "P", name: "p" + i })) });
const live = new Map();
let peak = 0;
for (let step = 0; step < 160; step++) {
  const roll = pick(10);
  const ids = [...live.keys()].sort();
  if (roll < 5 || !ids.length) {
    const a = pick(12);
    const b = (a + 1 + pick(11)) % 12;
    const made = await graph.relations.create("p:p" + a, "T" + step, "p:p" + b, { properties: { text: "z".repeat(6000) } });
    live.set(made.id, ["p:p" + a, "p:p" + b, null]);
  } else if (roll < 8) {
    const id = ids[pick(ids.length)];
    await graph.relations.delete(id);
    live.delete(id);
  } else {
    const id = ids[pick(ids.length)];
    await graph.relations.update(id, { set_properties: { step } });
    live.get(id)[2] = step;
  }
  peak = Math.max(peak, size());
  if (step % 20 === 19) {
    const rows = (await graph.relations.list({ limit: 1000 })).items;
    const found = rows.map((r) => JSON.stringify([r.id, r.from_entity, r.to_entity, r.properties.step ?? null])).sort();
    const expected = [...live].map(([id, value]) => JSON.stringify([id, ...value])).sort();
    if (found.join() !== expected.join()) throw new Error("wrong data at step " + step);
  }
}
console.log(saves >= 3, peak < 512 * 1024);
await graph.close();`,
  );
  expect(done).toMatchObject({ status: 0, signal: null, stderr: "" });
  expect(done.stdout).toBe("true true\n");
});

it("keeps every document and empties the log when a save needs more memory than the pool", () => {
  const done = child(
    tempKuzu("save-pool-"),
    `await graph.close();
const big = new SelfGraph(new KuzuStore(path, { max_db_size: 2 ** 32 }));
const text = "z".repeat(10000);
for (let a = 0; a < 1000; a += 250) {
  await big.insert.facts({ entities: Array.from({ length: 250 }, (_, i) => ({ type: "Note", name: "n" + (a + i), properties: { text } })) });
}
await big.close();
const small = new SelfGraph(new KuzuStore(path, { max_db_size: 2 ** 32, buffer_pool_size: 40 << 20 }));
const edit = (i) => "edit " + i + "y".repeat(20000);
for (let i = 0; i < 12; i++) await small.entities.update("note:n" + i, { properties: { text: edit(i) } });
const log = size();
let kept = (await small.entities.get("note:n12")).properties.text === text;
for (let i = 0; i < 12; i++) kept &&= (await small.entities.get("note:n" + i)).properties.text === edit(i);
console.log(kept, log < 120_000);
await small.close();`,
  );
  expect(done).toMatchObject({ status: 0, signal: null, stderr: "" });
  expect(done.stdout).toBe("true true\n");
});

it.each([true, false])(
  "keeps every document after a raw checkpoint runs out of memory, closed at once: %s",
  (closes) => {
    const done = child(
      tempKuzu("save-raw-pool-"),
      `await graph.close();
const text = "z".repeat(10000);
const edit = (i) => "edit " + i + "y".repeat(500);
const big = new SelfGraph(new KuzuStore(path, { max_db_size: 2 ** 32 }));
for (let a = 0; a < 1000; a += 250) {
  await big.insert.facts({ entities: Array.from({ length: 250 }, (_, i) => ({ type: "Note", name: "n" + (a + i), properties: { text } })) });
}
await big.close();
const small = new SelfGraph(new KuzuStore(path, { max_db_size: 2 ** 32, buffer_pool_size: 40 << 20 }));
for (let i = 0; i < 4; i++) await small.entities.update("note:n" + i, { properties: { text: edit(i) } });
console.log(await small.runCypher("CHECKPOINT").catch((exc) => exc.message.includes("buffer pool is full")));
if (!${closes}) {
  await small.entities.get("note:n0");
  console.log(size());
}
await small.close();
const after = new SelfGraph(new KuzuStore(path, { max_db_size: 2 ** 32 }));
let kept = true;
for (let i = 0; i < 1000; i++) kept &&= (await after.entities.get("note:n" + i)).properties.text === (i < 4 ? edit(i) : text);
console.log(kept);
await after.close();`,
    );
    expect(done).toMatchObject({ status: 0, signal: null, stderr: "" });
    expect(done.stdout).toBe(closes ? "true\ntrue\n" : "true\n0\ntrue\n");
  },
);

it.skipIf(windows)("keeps every committed write when the process is killed after a save", async () => {
  const path = tempKuzu("save-kill-");
  const done = child(path, `await people();\nawait fill("a", 7);\nprocess.kill(process.pid, "SIGKILL");`);
  expect(done).toMatchObject({ status: null, signal: "SIGKILL" });
  const graph = new SelfGraph(new KuzuStore(path, SMALL));
  const save = vi.spyOn(internal(graph), "save");
  expect(await graph.readiness()).toMatchObject({ error_code: null, counts: { entities: 10 } });
  expect((await graph.relations.list()).items.map((r) => r.to_entity)).toEqual(["person:bob"]);
  await write(graph, "b");
  expect(save).toHaveBeenCalled();
  expect((await graph.readiness()).counts?.entities).toBe(14);
  await graph.close();
});

it("moves every store on the path to the saved database and keeps what concurrent writers store", async () => {
  const path = tempKuzu("save-shared-");
  const [first, second] = [0, 1].map(() => new SelfGraph(new KuzuStore(path, SMALL)));
  await second.entities.create("Ann", "Person");
  const save = vi.spyOn(internal(first), "save");
  await write(first, "a");
  expect(save).toHaveBeenCalled();
  expect((await second.entities.get("person:ann"))?.name).toBe("Ann");
  const names = ["b", "c"].flatMap((tag) => Array.from({ length: 20 }, (_, i) => `${tag}${i}`));
  await Promise.all(
    names.map((name) =>
      (name[0] === "b" ? first : second).entities.create(name, "Note", { properties: { text: "z".repeat(20000) } }),
    ),
  );
  for (const graph of [first, second]) {
    const held = (await graph.entities.list({ limit: 100 })).items.map((e) => e.name).sort();
    expect(held).toEqual(["Ann", ...names, "a0", "a1", "a2", "a3"].sort());
  }
  await first.close();
  expect((await second.entities.get("person:ann"))?.name).toBe("Ann");
  await second.close();
});

it("postpones the save during a pinned read and an open raw transaction", async () => {
  const path = tempKuzu("save-pinned-");
  const [reader, writer] = [0, 1].map(() => new SelfGraph(new KuzuStore(path, SMALL)));
  await writer.entities.create("Ann", "Person");
  await reader.entities.list();
  const store = internal(reader);
  const reconnect = vi.spyOn(store, "connect");
  store.leases += 1;
  await write(writer, "a");
  expect(reconnect).not.toHaveBeenCalled();
  store.leases -= 1;
  await write(writer, "b", 1);
  expect(reconnect).toHaveBeenCalledTimes(1);

  await reader.runCypher("BEGIN TRANSACTION");
  for (let i = 0; i < 4; i++) {
    await reader.runCypher("CREATE (:N {pk: $pk, doc: $doc})", { pk: `raw${i}`, doc: "z".repeat(60000) });
  }
  await reader.runCypher("COMMIT");
  expect(reconnect).toHaveBeenCalledTimes(1);
  await write(writer, "c", 1);
  expect(reconnect).toHaveBeenCalledTimes(2);
  const count = await writer.runCypher("MATCH (n:N) WHERE n.pk STARTS WITH 'raw' RETURN count(*) AS n");
  expect(count.rows).toEqual([{ n: 4 }]);
  await reader.close();
  await writer.close();
});

it("does not let a nested write on another store split the outer write with a save", async () => {
  const path = tempKuzu("save-nested-");
  const [outer, inner] = [0, 1].map(() => new SelfGraph(new KuzuStore(path, SMALL)));
  await inner.entities.create("Ann", "Person");
  const save = vi.spyOn(internal(outer), "save");
  await outer.store.transaction(async () => {
    await outer.entities.create("Bob", "Person");
    await write(outer, "a");
    await inner.store.transaction(async () => {});
    await write(outer, "b");
    expect(save).not.toHaveBeenCalled();
  });
  await write(outer, "c", 1);
  expect(save).toHaveBeenCalledTimes(1);
  expect(await inner.readiness()).toMatchObject({ error_code: null, counts: { entities: 11 } });
  await outer.close();
  await inner.close();
});

it("saves again after a statement that outlives its write", async () => {
  const graph = new SelfGraph(new KuzuStore(tempKuzu("save-late-"), SMALL));
  const save = vi.spyOn(internal(graph), "save");
  let end = () => {};
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  let late: Promise<unknown> = ended;
  await graph.store.transaction(async () => {
    await graph.entities.create("Ann", "Person");
    late = ended.then(() => graph.readiness());
  });
  end();
  await late;
  expect(save).not.toHaveBeenCalled();
  await write(graph, "a");
  await write(graph, "b", 1);
  expect(save).toHaveBeenCalled();
  await graph.close();
});

it("waits out a short lock, fails one call on a long one, and recovers", async () => {
  const path = tempKuzu("save-locked-");
  const graph = new SelfGraph(new KuzuStore(path, SMALL));
  await graph.initialize();
  const store = internal(graph);
  const save = store.save.bind(store);
  let hold = 0;
  let saves = 0;
  let release = async () => {};
  store.save = async (saver) => {
    const reopen = saver.reopen;
    saves += 1;
    Object.assign(saver, {
      reopen: async () => {
        if (hold) {
          release = await holdKuzuLock(path);
          if (hold === 1) void sleep(300).then(release);
          hold = 0;
        }
        await reopen();
      },
    });
    await save(saver).finally(() => Object.assign(saver, { reopen }));
  };
  hold = 1;
  await write(graph, "a");
  expect([hold, saves]).toEqual([0, 1]);
  hold = 2;
  let done = 0;
  const failed = await (async () => {
    for (; done < 9; done++) await write(graph, `b${done}`, 1);
  })().catch((exc: unknown) => exc);
  expect(failed).toMatchObject({ code: "store_locked" });
  expect(String(failed)).toContain("another process");
  await release();
  const other = new SelfGraph(new KuzuStore(path, SMALL));
  expect(await other.readiness()).toMatchObject({ error_code: null, counts: { entities: 4 + done } });
  await write(graph, "c", 1);
  expect((await graph.readiness()).counts?.entities).toBe(5 + done);
  await graph.close();
  await other.close();
});
