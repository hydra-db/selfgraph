import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir } from "./helpers.js";

const FACTS = {
  entities: [
    { type: "Person", name: "Ann" },
    { type: "Company", name: "Acme" },
  ],
  relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme" }],
};

const exporter = new InMemorySpanExporter();

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));
});

afterAll(() => {
  trace.disable();
  context.disable();
});

beforeEach(() => exporter.reset());

const HIDE_API = `export async function resolve(specifier, context, next) {
  if (specifier === "@opentelemetry/api") {
    throw Object.assign(new Error("Cannot find package '@opentelemetry/api'"), { code: "ERR_MODULE_NOT_FOUND" });
  }
  return next(specifier, context);
}
`;

const PROVIDER = `import { trace } from "API";
import { BasicTracerProvider, SimpleSpanProcessor } from "SDK";
const exporter = {
  export(spans, done) {
    for (const span of spans) process.stderr.write(\`span \${span.name}\\n\`);
    done({ code: 0 });
  },
  shutdown: async () => {},
};
trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));
`;

const finished = () => exporter.getFinishedSpans().map((s) => [s.name, { ...s.attributes }] as const);

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "trace");

  it("emits a search span with hit counts and tiers", async () => {
    const g = open();
    await g.insert.facts(FACTS);
    await g.search("Ann", { kinds: ["entity"] });
    expect(finished().at(-1)).toEqual([
      "selfgraph.search",
      {
        "selfgraph.namespace": g.namespace,
        "selfgraph.hits": 1,
        "selfgraph.entities": 1,
        "selfgraph.passages": 0,
        "selfgraph.tier.seeds": "bm25",
        "selfgraph.tier.rerank": "off",
      },
    ]);
  });
}

describe("built CLI", () => {
  beforeAll(buildCli);

  it("sends spans to a provider set at startup, and none once the API cannot load", () => {
    const dir = tempDir("sg-trace-");
    const url = (name: string) => pathToFileURL(createRequire(import.meta.url).resolve(name)).href;
    const imports = (...names: string[]) => names.map((n) => `--import=${pathToFileURL(join(dir, n))}`).join(" ");
    writeFileSync(join(dir, "hooks.mjs"), HIDE_API);
    writeFileSync(
      join(dir, "hide.mjs"),
      'import { register } from "node:module";\nregister("./hooks.mjs", import.meta.url);\n',
    );
    const provider = PROVIDER.replace("API", url("@opentelemetry/api"));
    writeFileSync(join(dir, "provider.mjs"), provider.replace("SDK", url("@opentelemetry/sdk-trace-base")));
    const kuzu = ["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", "trace"];
    const env = { NODE_OPTIONS: imports("provider.mjs") };
    const inserted = runCli([...kuzu, "insert", "facts", "-"], { input: JSON.stringify(FACTS), env });
    expect([inserted.code, inserted.err.match(/^span .*$/gm)]).toEqual([0, ["span selfgraph.insert.facts"]]);
    const near = runCli([...kuzu, "neighbors", "person:ann"], {
      env: { NODE_OPTIONS: imports("hide.mjs", "provider.mjs") },
    });
    expect([near.out, near.err.includes("span ")]).toMatchObject([
      { neighbors: [{ entity: { id: "company:acme" } }] },
      false,
    ]);
  });

  it("flushes the spans a batching provider holds before it exits", () => {
    const dir = tempDir("sg-trace-");
    const url = (name: string) => pathToFileURL(createRequire(import.meta.url).resolve(name)).href;
    const provider = PROVIDER.replace("API", url("@opentelemetry/api")).replaceAll(
      "SimpleSpanProcessor",
      "BatchSpanProcessor",
    );
    writeFileSync(join(dir, "provider.mjs"), provider.replace("SDK", url("@opentelemetry/sdk-trace-base")));
    const kuzu = ["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", "trace"];
    const env = { NODE_OPTIONS: `--import=${pathToFileURL(join(dir, "provider.mjs"))}` };
    const inserted = runCli([...kuzu, "insert", "facts", "-"], { input: JSON.stringify(FACTS), env });
    expect([inserted.code, inserted.err.match(/^span .*$/gm)]).toEqual([0, ["span selfgraph.insert.facts"]]);
  });
});

await forEachStore("tracing", suite);
