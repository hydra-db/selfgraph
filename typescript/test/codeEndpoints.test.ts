import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { assignIds, fileFacts } from "../src/code/facts.js";
import type { ProjectModel } from "../src/code/model.js";
import { available, parseFile } from "../src/code/parse.js";
import { resolve } from "../src/code/resolve.js";
import { freshGraphs, KUZU_SPEC } from "./helpers.js";

const ENDPOINTS = fileURLToPath(new URL("../../tests/fixtures/code-endpoints", import.meta.url));
const EXPOSED = [
  "function:py/users.py:user endpoint:get-/users/{user_id} ",
  "function:py/users.py:user endpoint:put-/users/{user_id} ",
  "function:py/users.py:health endpoint:get-/health ",
  "function:py/items.py:read_item endpoint:get-/items/{item_id} ",
  "method:py/items.py:admin.remove endpoint:delete-/items/{item_id} ",
  "function:ts/server.ts:getuser endpoint:get-/users/{id} scope",
  "function:ts/orders.ts:listorders endpoint:post-/orders import",
  "file:ts/server.ts endpoint:patch-/users/{id} ",
  "method:java/accountcontroller.java:accountcontroller.get endpoint:get-/api/accounts/{id} ",
  "method:java/accountcontroller.java:accountcontroller.create endpoint:post-/api/accounts ",
  "method:java/accountcontroller.java:accountcontroller.search endpoint:get-/api/accounts/search ",
  "method:java/accountcontroller.java:accountcontroller.search endpoint:post-/api/accounts/search ",
  "function:go/main.go:health endpoint:any-/health scope",
  "method:go/main.go:server.getitem endpoint:get-/items/{id} member",
  "function:go/main.go:health endpoint:post-/orders/{id} scope",
  "function:go/main.go:health endpoint:put-/orders/{id} scope",
];
const REQUESTED = [
  "function:ts/client.ts:loaduser endpoint:patch-/users/{id} [4]",
  "function:ts/client.ts:loaduser endpoint:post-/orders [6, 7]",
  "function:ts/client.ts:loaduser endpoint:delete-/items/{item_id} [8]",
  "function:py/client.py:fetch_account endpoint:get-/api/accounts/{id} [6]",
  "function:py/client.py:search endpoint:post-/api/accounts/search [10]",
  "method:java/accountclient.java:accountclient.load endpoint:get-/api/accounts/{id} [8]",
  "method:java/accountclient.java:accountclient.create endpoint:post-/api/accounts [12]",
];

describe.skipIf(!["python", "typescript", "java", "go"].every((l) => available(l)))("code endpoints", () => {
  const open = freshGraphs(KUZU_SPEC, "code_endpoints");

  it("registers Express routes on any receiver the file binds to an app or router", async () => {
    const text =
      'import express, { Router } from "express";\n' +
      'const ex = require("express");\n' +
      "const server = express();\nconst api = express.Router();\nconst admin = Router();\nconst r = ex();\n" +
      "const db = makeDb();\nfunction h(req, res) {}\n" +
      'server.get("/a", h);\napi.post("/b", h);\nadmin.delete("/c", h);\nr.patch("/d", h);\n' +
      'router.put("/e", h);\ndb.get("/f", h);\n';
    const model = await parseFile({ root: 0, path: "r.ts", source_id: "r.ts", language: "typescript", text });
    expect(model.routes.map((r) => [r.method, r.path])).toEqual([
      ["GET", "/a"],
      ["POST", "/b"],
      ["DELETE", "/c"],
      ["PATCH", "/d"],
      ["PUT", "/e"],
    ]);
  });

  it("requests the one endpoint a client call with a literal path matches", async () => {
    const g = open();
    await g.code.index(ENDPOINTS);
    const rows = [];
    for await (const r of g.relations.iterate({ type: "REQUESTS" })) rows.push(r);
    const lines = rows.map((r) => `${r.from_entity} ${r.to_entity} [${(r.properties.lines as number[]).join(", ")}]`);
    expect(lines.sort()).toEqual([...REQUESTED].sort());
    const orders = rows.find((r) => r.to_entity === "endpoint:post-/orders")!;
    const quotes = (await g.relations.evidence(orders.id)).items.map((e) => e.quote).sort();
    expect(quotes).toEqual([
      'await fetch("/orders", options);',
      'await fetch("https://api.example.com/orders", { method: "POST" });',
    ]);
  });

  it("prefixes Express router routes for each local mount", async () => {
    const text =
      'import express, { Router } from "express";\n' +
      "const app = express();\n" +
      "const api = Router();\n" +
      "const v1 = Router();\n" +
      "const dynamic = Router();\n" +
      'v1.get("/items/:id", show);\n' +
      'api.get("/info", info);\n' +
      'dynamic.get("/hidden", show);\n' +
      'app.get("/health", health);\n' +
      'api.use("/v1", v1);\n' +
      'app.use("/api/", api);\n' +
      'app.use("/other", api);\n' +
      'unrelated.use("/wrong", api);\n' +
      "app.use(prefix, dynamic);\n";
    const model = await parseFile({ root: 0, path: "r.ts", source_id: "r.ts", language: "typescript", text });
    expect(model.routes.map((r) => [r.method, r.path, r.handler])).toEqual([
      ["GET", "/api/v1/items/{id}", "show"],
      ["GET", "/other/v1/items/{id}", "show"],
      ["GET", "/api/info", "info"],
      ["GET", "/other/info", "info"],
      ["GET", "/health", "health"],
    ]);
  });

  it("exposes route handlers through endpoints with templated paths", async () => {
    const g = open();
    await g.code.index(ENDPOINTS);
    const exposed: string[] = [];
    for await (const r of g.relations.iterate({ type: "EXPOSES" })) {
      exposed.push(`${r.from_entity} ${r.to_entity} ${r.properties.resolution ?? ""}`);
    }
    expect(exposed.sort()).toEqual([...EXPOSED].sort());
    const endpoints = new Map<string, unknown[]>();
    for await (const e of g.entities.iterate({ type: "Endpoint" })) endpoints.set(e.id, [e.name, e.properties]);
    expect(endpoints.size).toBe(16);
    expect(endpoints.get("endpoint:get-/users/{user_id}")).toEqual([
      "GET /users/{user_id}",
      { method: "GET", path: "/users/{user_id}" },
    ]);
    expect(endpoints.get("endpoint:any-/health")).toEqual(["ANY /health", { method: "ANY", path: "/health" }]);
    const skipped = ["dynamic", "hidden", "cached", "prefix", "/x"];
    expect([...endpoints.keys()].filter((id) => skipped.some((word) => id.includes(word)))).toEqual([]);
  });

  it("quotes the registration line as route evidence that slices back out of the text", async () => {
    const text =
      "s = '\u{1f600}'\n\nclass Api:\n    @app.route('/café/<name>', methods=('POST',))  \n    def post(self):\n        pass\n";
    const model = await parseFile({ root: 0, path: "api.py", source_id: "api.py", language: "python", text });
    const project: ProjectModel = { roots: ["/r"], names: ["r"], files: [model] };
    assignIds(project);
    const facts = fileFacts(model, resolve(project));
    const [exposes] = facts.relations.filter((r) => r.type === "EXPOSES");
    expect([exposes!.from_entity, exposes!.to_entity]).toEqual([
      "method:api.py:api.post",
      "endpoint:post-/café/{name}",
    ]);
    const [evidence] = exposes!.evidence;
    expect(evidence!.quote).toBe("@app.route('/café/<name>', methods=('POST',))");
    expect([...text].slice(evidence!.start_offset, evidence!.end_offset).join("")).toBe(evidence!.quote);
    expect(exposes!.properties).toEqual({ lines: [4] });
  });
});
