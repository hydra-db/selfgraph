import { afterAll, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import {
  DEFAULT_SETTINGS,
  diffTimeline,
  type GraphDiff,
  type SelfGraph,
  type TimelineEvent,
  ValidationError,
} from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { encodeCursor } from "../src/resources/common.js";
import {
  ANN_AT_ACME,
  forEachStore,
  freshGraphs,
  SINGLE_EMPLOYER,
  type StoreSpec,
  tempKuzu,
  uniqueNs,
} from "./helpers.js";

async function instant(): Promise<Date> {
  await new Promise((r) => setTimeout(r, 10));
  const stamp = new Date();
  await new Promise((r) => setTimeout(r, 10));
  return stamp;
}

/**
 * Write a window holding every kind of change, some sharing a known time.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<[Date, Date]>): the window's since and until.
 */
async function history(g: SelfGraph): Promise<[Date, Date]> {
  await g.insert.facts({ entities: ANN_AT_ACME.entities });
  const start = await instant();
  await g.insert.facts({ entities: [{ type: "Tool", name: "Anvil" }] }, { source_id: "doc" });
  const acme = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
  await g.relations.certify(acme.id, { by: "alice" });
  await g.relations.uncertify(acme.id);
  await g.relations.create("person:ann", "WORKS_AT", "company:globex");
  await g.preferences.create("person:ann", "tool", "tool:anvil");
  const decision = await g.decisions.create("Pick a tool", { actor_entity: "person:ann" });
  await g.decisions.update(decision.id, { summary: "the anvil" });
  return [start, await instant()];
}

/**
 * Read a diff page by page, passing until only on the first page.
 *
 * @param g (SelfGraph): the graph.
 * @param since (Date): the window start.
 * @param until (Date): the window end.
 * @param options ({ entity?: string; limit: number }): the entity and page size.
 * @return (Promise<GraphDiff[]>): every page.
 */
async function pages(g: SelfGraph, since: Date, until: Date, options: { entity?: string; limit: number }) {
  const out = [await g.diff(since, until, options)];
  while (out.at(-1)!.next_cursor !== null)
    out.push(await g.diff(since, null, { ...options, cursor: out.at(-1)!.next_cursor }));
  return out;
}

const changes = (events: TimelineEvent[]) =>
  events.map((e) => [e.change, e.record.id, "revision" in e.record ? e.record.revision : 0]);

const ids = (records: Array<{ id: string; revision?: number }>) =>
  records.map((r) => `${r.id} ${r.revision ?? 0}`).sort();

const position = (cursor: string): unknown[] => JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "diff_paging");

  it.each([1, 2, 5])("pages cover every change once in timeline order with limit %i", async (limit) => {
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    const [start, end] = await history(g);
    const full = await g.diff(start, end);
    const all = await pages(g, start, end, { limit });
    expect(all.slice(0, -1).map((p) => diffTimeline(p).length)).toEqual(all.slice(0, -1).map(() => limit));
    expect(diffTimeline(all.at(-1)!).length).toBeGreaterThanOrEqual(1);
    expect(diffTimeline(all.at(-1)!).length).toBeLessThanOrEqual(limit);
    expect(all.flatMap((p) => changes(diffTimeline(p)))).toEqual(changes(diffTimeline(full)));
    expect(all.every((p) => p.since.getTime() === start.getTime() && p.until.getTime() === end.getTime())).toBe(true);
    const { since: _s, until: _u, limitations: _l, limitation_codes: _c, next_cursor: more, ...lists } = full;
    expect(more).toBeNull();
    for (const name of Object.keys(lists) as Array<keyof typeof lists>) {
      expect(ids(all.flatMap((p) => p[name] as Array<{ id: string }>))).toEqual(
        ids(full[name] as Array<{ id: string }>),
      );
    }
    expect(await g.diff(start, end, { limit: 1000 })).toEqual(full);
  });

  it("pages one entity and rejects foreign and malformed cursors", async () => {
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    const [start, end] = await history(g);
    const full = await g.diff(start, end, { entity: "person:ann" });
    const all = await pages(g, start, end, { entity: "Person:Ann", limit: 2 });
    expect(all.length).toBeGreaterThan(1);
    expect(all.flatMap((p) => changes(diffTimeline(p)))).toEqual(changes(diffTimeline(full)));
    const cursor = all[0]!.next_cursor!;
    expect(position(cursor)[2]).toBe("person:ann");
    const later = await instant();
    const foreign: Array<[Date, Date | null, string | null]> = [
      [start, null, null],
      [start, null, "tool:anvil"],
      [start, later, "person:ann"],
      [later, null, "person:ann"],
    ];
    for (const [since, until, entity] of foreign) {
      const error = await g.diff(since, until, { entity, cursor, limit: 2 }).catch((e) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect([error.code, error.field]).toEqual(["invalid_cursor", "cursor"]);
      expect(error.message).toContain("invalid cursor");
    }
    const parts = position(cursor);
    const malformed = [
      "not base64!",
      encodeCursor("12"),
      encodeCursor("[1,2]"),
      encodeCursor(JSON.stringify(parts, null, 1)),
      encodeCursor(JSON.stringify([...parts.slice(0, 4), "bogus", ...parts.slice(5)])),
    ];
    for (const bad of malformed) {
      const error = await g.diff(start, null, { entity: "person:ann", cursor: bad, limit: 2 }).catch((e) => e);
      expect(error.code).toBe("invalid_cursor");
    }
    for (const [limit, message] of [
      [0, "limit must be >= 1"],
      [1001, "limit must be <= 1000"],
      [1.5, "limit must be"],
    ] as const) {
      await expect(g.diff(start, end, { limit })).rejects.toThrow(message);
    }
    const rest = await g.diff(start, null, { entity: "person:ann", cursor });
    expect(rest.next_cursor).toBeNull();
    expect(changes(diffTimeline(rest))).toEqual(changes(diffTimeline(full)).slice(2));
  });
}

await forEachStore("graph diff paging", suite);

const uri = tempKuzu("selfgraph-diff-paging-");
afterAll(close);

/**
 * Run the CLI in process and capture what it prints.
 *
 * @param args (string[]): the CLI arguments after the store flags.
 * @return (Promise<string>): stdout.
 */
async function cli(args: string[]): Promise<string> {
  const chunks: string[] = [];
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown, cb?: unknown) => {
    chunks.push(String(chunk));
    if (typeof cb === "function") cb();
    return true;
  });
  try {
    expect(await main(["--store", "kuzu", "--uri", `${uri}-cli`, "--namespace", "paging", ...args])).toBe(0);
  } finally {
    write.mockRestore();
  }
  return chunks.join("");
}

it("pages graph diff on the CLI and MCP", async () => {
  const start = await instant();
  for (const name of ["Ann", "Anvil", "Hammer"]) await cli(["entity", "create", "--name", name, "--type", "T"]);
  const end = await instant();
  const flags = ["diff", "--since", start.toISOString(), "--until", end.toISOString(), "--limit", "2"];
  const first = JSON.parse(await cli([...flags, "--json"])) as GraphDiff;
  expect(first.entities_created.map((e) => e.id)).toEqual(["t:ann", "t:anvil"]);
  expect(first.next_cursor).not.toBeNull();
  const second = JSON.parse(
    await cli(["diff", "--since", start.toISOString(), "--cursor", first.next_cursor!, "--json"]),
  );
  expect([second.entities_created.map((e: { id: string }) => e.id), second.next_cursor]).toEqual([["t:hammer"], null]);
  const view = JSON.parse(await cli([...flags, "--timeline", "--json"]));
  expect(view.events.map((e: { record: { id: string } }) => e.record.id)).toEqual(["t:ann", "t:anvil"]);
  expect(view.next_cursor).toBe(first.next_cursor);
  expect((await cli([...flags, "--timeline"])).trimEnd().split("\n").at(-1)).toBe(`Next cursor: ${first.next_cursor}`);
  expect((await cli(flags)).trimEnd().split("\n").at(-1)).toBe(`Next cursor: ${first.next_cursor}`);

  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("mcp_diff_paging") });
  const since = (await instant()).toISOString();
  for (const name of ["Ann", "Anvil", "Hammer"]) await callTool("create_entity", { name, type: "T" });
  const page = (await callTool("graph_diff", { since, limit: 2 })).result as GraphDiff;
  expect(page.entities_created.map((e) => e.id)).toEqual(["t:ann", "t:anvil"]);
  const events = (await callTool("graph_diff", { since, cursor: page.next_cursor, limit: 2, timeline: true }))
    .result as { events: Array<{ record: { id: string } }>; next_cursor: string | null };
  expect([events.events.map((e) => e.record.id), events.next_cursor]).toEqual([["t:hammer"], null]);
  const foreign = await callTool("graph_diff", { since: (await instant()).toISOString(), cursor: page.next_cursor });
  expect(foreign.isError).toBe(true);
  expect(foreign.result).toMatchObject({ code: "invalid_cursor" });
});
