import { expect, it, vi } from "vitest";
import { KuzuStore } from "../src/index.js";
import type { EdgeRow, EdgeWrite, Props } from "../src/protocols.js";

const NS = "default";

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

async function seeded(rand: () => number): Promise<{ store: KuzuStore; ids: string[] }> {
  const store = new KuzuStore(":memory:", { max_db_size: 1 << 30 });
  await store.initialize();
  const ids = Array.from({ length: 30 }, (_, i) => `t:${String(i).padStart(2, "0")}`);
  await store.upsertNodes(
    NS,
    "Entity",
    ids.map((id) => [id, { id, name: id }]),
  );
  const triples = ids.flatMap((a) => ids.flatMap((b) => ["KNOWS", "LIKES"].map((t) => [a, b, t] as const)));
  const rows: EdgeWrite[] = [];
  for (let n = 0; n < 160; n++) {
    const [a, b, t] = triples.splice(Math.floor(rand() * triples.length), 1)[0];
    const props: Props = { revision: 1 + Math.floor(rand() * 3), is_current: rand() < 0.7 };
    if (rand() < 0.8) props.id = `relation:${String(Math.floor(rand() * 1e6)).padStart(7, "0")}:${n}`;
    rows.push([t, a, b, props]);
  }
  await store.createEdges(NS, "Entity", "Entity", rows);
  return { store, ids };
}

function edgeKey(edge: EdgeRow): string {
  const sid = edge.props.id as string | undefined;
  return JSON.stringify([sid == null, sid ?? "", edge.props.revision, edge.from_id, edge.to_id, edge.type]);
}

it("list reads send one statement and match per-id reads", async () => {
  const rand = random(20261210);
  const { store, ids } = await seeded(rand);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];
  try {
    const internal = store as unknown as { exec: (query: string, params?: Props) => Promise<unknown> };
    const execute = vi.spyOn(internal, "exec");
    const texts: string[][] = [];
    for (const size of [2, 5, 20]) {
      execute.mockClear();
      const keys = ids.slice(0, size);
      await store.matchEdges(NS, { from_label: "Entity", from_in: keys, limit: 10 });
      await store.matchEdges(NS, { from_label: "Entity", to_in: keys, limit: 10 });
      await store.matchNodes(NS, "Entity", { any_of: { id: keys }, limit: 10 });
      await store.nodesExist(NS, "Entity", keys);
      texts.push(execute.mock.calls.map(([query]) => query));
    }
    expect(texts[1]).toEqual(texts[0]);
    expect(texts[2]).toEqual(texts[0]);
    expect(texts[0].some((query) => query.includes("UNION"))).toBe(false);
    for (let trial = 0; trial < 40; trial++) {
      const keys = Array.from({ length: 2 + Math.floor(rand() * 31) }, () => pick([...ids, "t:missing"]));
      const side = pick(["from_in", "to_in"] as const);
      const options = {
        from_label: "Entity",
        current_only: rand() < 0.5,
        ...(rand() < 0.3 ? { type: pick(["KNOWS", "LIKES"]) } : {}),
      };
      const skip = Math.floor(rand() * 13);
      const limit = 1 + Math.floor(rand() * 15);
      const got = await store.matchEdges(NS, { ...options, [side]: keys, skip, limit });
      const merged: EdgeRow[] = [];
      for (const key of new Set(keys)) {
        merged.push(...(await store.matchEdges(NS, { ...options, [side]: [key], skip: 0, limit: skip + limit })));
      }
      merged.sort((a, b) => (edgeKey(a) < edgeKey(b) ? -1 : edgeKey(a) > edgeKey(b) ? 1 : 0));
      expect(got).toEqual(merged.slice(skip, skip + limit));
      const nodeKeys = keys.slice(0, 2 + Math.floor(rand() * (keys.length - 1)));
      const present = [...new Set(nodeKeys)].filter((id) => ids.includes(id)).sort();
      const nodes = await store.matchNodes(NS, "Entity", { any_of: { id: nodeKeys }, skip, limit });
      expect(nodes.map((node) => node.id)).toEqual(present.slice(skip, skip + limit));
      expect([...(await store.nodesExist(NS, "Entity", nodeKeys))].sort()).toEqual(present);
    }
  } finally {
    await store.close();
  }
}, 60_000);
