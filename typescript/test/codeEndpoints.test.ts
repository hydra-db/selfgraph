import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { available } from "../src/code/parse.js";
import { freshGraphs, KUZU_SPEC } from "./helpers.js";

const ENDPOINTS = fileURLToPath(new URL("../../tests/fixtures/code-endpoints", import.meta.url));
const REQUESTED = [
  "function:ts/client.ts:loaduser endpoint:patch-/users/{id} [4] route",
  "function:ts/client.ts:loaduser endpoint:post-/orders [6, 7] host",
  "function:ts/client.ts:loaduser endpoint:delete-/items/{item_id} [8] route",
  "function:py/client.py:fetch_account endpoint:get-/api/accounts/{id} [6] host",
  "function:py/client.py:search endpoint:post-/api/accounts/search [10] route",
  "method:java/accountclient.java:accountclient.load endpoint:get-/api/accounts/{id} [8] host",
  "method:java/accountclient.java:accountclient.create endpoint:post-/api/accounts [12] route",
  "function:ts/quoted.ts:quoted endpoint:patch-/users/{id} [2] route",
  "function:ts/quoted.ts:quoted endpoint:delete-/items/{item_id} [3] route",
  "function:py/shapes.py:keyword endpoint:get-/api/accounts/{id} [6] route",
  "function:py/shapes.py:positional endpoint:post-/api/accounts [10] route",
  "function:py/shapes.py:keywords endpoint:post-/api/accounts/search [14] route",
  "function:py/shapes.py:mixed endpoint:patch-/users/{id} [18] host",
  "function:py/shapes.py:chosen endpoint:post-/api/accounts [22] method",
  "function:py/shapes.py:given endpoint:get-/api/accounts/{id} [26] name",
  "function:py/shapes.py:spread endpoint:post-/api/accounts [30] method",
  "function:ts/shapes.ts:called endpoint:post-/orders [3] route",
  "function:ts/shapes.ts:configured endpoint:delete-/items/{item_id} [4] route",
  "function:ts/shapes.ts:requested endpoint:patch-/users/{id} [5] host",
  "function:ts/shapes.ts:defaulted endpoint:get-/api/accounts/{id} [6] route",
  "function:ts/shapes.ts:chosen endpoint:post-/orders [7] method",
  "function:ts/shapes.ts:given endpoint:post-/orders [8] name",
  "function:ts/shapes.ts:body endpoint:post-/orders [13] route",
  "function:ts/shapes.ts:bodyconfig endpoint:patch-/users/{id} [14] route",
  "function:ts/shapes.ts:bodyspread endpoint:post-/orders [15] route",
  "function:ts/shapes.ts:opaque endpoint:get-/api/accounts/{id} [18] host",
  "function:ts/shapes.ts:opaquespread endpoint:delete-/items/{item_id} [19] host",
  "function:ts/shapes.ts:opaquebody endpoint:post-/orders [20] host",
  "function:ts/shapes.ts:calledempty endpoint:get-/api/accounts/{id} [24] route",
  "function:ts/shapes.ts:cast endpoint:get-/api/accounts/{id} [25] host",
  "function:ts/shapes.ts:castfetch endpoint:post-/orders [27] method",
];

describe.skipIf(!["python", "typescript", "java", "go"].every((l) => available(l)))("code endpoints", () => {
  const open = freshGraphs(KUZU_SPEC, "code_endpoints");

  it("requests the one endpoint a client call with a literal path matches", async () => {
    const g = open();
    await g.code.index(ENDPOINTS);
    const rows = [];
    for await (const r of g.relations.iterate({ type: "REQUESTS" })) rows.push(r);
    const lines = rows.map(
      (r) =>
        `${r.from_entity} ${r.to_entity} [${(r.properties.lines as number[]).join(", ")}] ${r.properties.resolution}`,
    );
    expect(lines.sort()).toEqual([...REQUESTED].sort());
    const orders = rows.find((r) => r.from_entity.endsWith(":loaduser") && r.to_entity === "endpoint:post-/orders")!;
    const quotes = (await g.relations.evidence(orders.id)).items.map((e) => e.quote).sort();
    expect(quotes).toEqual([
      'await fetch("/orders", options);',
      'await fetch("https://api.example.com/orders", { method: "POST" });',
    ]);
  });
});
