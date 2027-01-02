import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { live, PY, py, ts } from "./conformance/helpers.js";
import {
  CALLBACKS_FIXTURE,
  CPP_FIXTURE,
  codeGraph,
  codeRemoteGraph,
  ENDPOINTS_FIXTURE,
  GO_FIXTURE,
  GO_METHODS_FIXTURE,
  JVM_FIXTURE,
  MAY_CALL_FIXTURE,
  NARROW_FIXTURE,
  RESOLVE_FIXTURE,
  RUST_FIXTURE,
  SCALA_CSHARP_FIXTURE,
  SCIP_FIXTURE,
  SCRIPTS_FIXTURE,
  SELF_FIXTURE,
  TYPES_FIXTURE,
  WORKSPACE_FIXTURE,
} from "./conformance/ts_side.js";
import { uniqueNs } from "./helpers.js";

type CodeGraph = { relations: [string, string, string, string, { resolution?: string }][] };

describe.skipIf(!PY)("cross-language conformance with the Python SDK", () => {
  it.skipIf(!live.get("kuzu"))("kuzu: remote code ids, results and evidence match in both languages", async () => {
    const fromTs = await ts("kuzu", uniqueNs("conf_remote_ts"), codeRemoteGraph);
    expect(fromTs).toEqual(py("code_remote", "kuzu", uniqueNs("conf_remote_py")));
  });

  it.skipIf(!live.get("kuzu"))(
    "kuzu: both languages link routes to their handlers and client calls alike",
    async () => {
      const fromTs = (await ts("kuzu", uniqueNs("conf_endpoints_ts"), (g) => codeGraph(g, ENDPOINTS_FIXTURE))) as {
        relations: [string, string, string, string][];
      };
      expect(fromTs).toEqual(py("code_endpoints", "kuzu", uniqueNs("conf_endpoints_py")));
      expect(fromTs.relations.filter((r) => r[2] === "EXPOSES").length).toBe(18);
      expect(fromTs.relations.filter((r) => r[2] === "REQUESTS").length).toBe(31);
    },
  );

  it.skipIf(!live.get("kuzu"))("kuzu: both languages index the code fixture into the same graph", async () => {
    const fromTs = (await ts("kuzu", uniqueNs("conf_code_ts"), codeGraph)) as {
      second: { files: { status: string }[] };
      entities: unknown[];
      languages: unknown[];
    };
    expect(fromTs).toEqual(py("code", "kuzu", uniqueNs("conf_code_py")));
    expect([fromTs.entities.length, fromTs.languages.length]).toEqual([205, 19]);
    expect([...new Set(fromTs.second.files.map((f) => f.status))]).toEqual(["unchanged"]);
  });

  it.skipIf(!live.get("kuzu"))("kuzu: both languages resolve calls, imports, and bases alike", async () => {
    const fromTs = (await ts("kuzu", uniqueNs("conf_resolve_ts"), (g) => codeGraph(g, RESOLVE_FIXTURE))) as CodeGraph;
    expect(fromTs).toEqual(py("code_resolve", "kuzu", uniqueNs("conf_resolve_py")));
    const counts: Record<string, number> = {};
    for (const [, , type, , { resolution }] of fromTs.relations) {
      if (resolution) counts[`${type} ${resolution}`] = (counts[`${type} ${resolution}`] ?? 0) + 1;
    }
    expect(counts).toEqual({
      "CALLS import": 13,
      "CALLS member": 36,
      "CALLS scope": 5,
      "CONSTRUCTS import": 3,
      "CONSTRUCTS scope": 10,
      "EXTENDS import": 1,
      "EXTENDS scope": 2,
      "IMPLEMENTS scope": 3,
      "IMPORTS path": 15,
      "REEXPORTS path": 3,
      "REFERENCES scope": 1,
    });
  });

  it.skipIf(!live.get("kuzu")).each([
    ["resolve a package root's imports of itself and directory imports alike", "code_self", SELF_FIXTURE, null, 10],
    ["link the packages of a monorepo alike", "code_workspace", WORKSPACE_FIXTURE, null, 23],
    ["resolve receivers through declared types alike", "code_types", TYPES_FIXTURE, "member", 12],
    ["narrow receivers and resolve conditional imports alike", "code_narrow", NARROW_FIXTURE, "member", 9],
    ["resolve C++ headers, macros, and namespaces alike", "code_cpp", CPP_FIXTURE, "member", 3],
    ["resolve Ruby and PHP modules, mixins, and namespaces alike", "code_ruby_php", SCRIPTS_FIXTURE, "member", 6],
    [
      "resolve Java and Kotlin packages, overloads, extensions, and local functions alike",
      "code_jvm",
      JVM_FIXTURE,
      "member",
      11,
    ],
    [
      "resolve Scala packages and C# namespaces, usings, and extensions alike",
      "code_scala_csharp",
      SCALA_CSHARP_FIXTURE,
      "member",
      5,
    ],
    ["resolve Go modules, literals, and embedding alike", "code_go", GO_FIXTURE, "member", 5],
    ["link Go types to interfaces by their methods alike", "code_go_methods", GO_METHODS_FIXTURE, "methods", 19],
    ["resolve Rust crates, modules, and trait bounds alike", "code_rust", RUST_FIXTURE, "member", 4],
    ["type callbacks and destructured names alike", "code_callbacks", CALLBACKS_FIXTURE, "member", 7],
  ] as const)("kuzu: both languages %s", async (_, mode, fixture, how, count) => {
    const fromTs = (await ts("kuzu", uniqueNs(`conf_${mode}_ts`), (g) => codeGraph(g, fixture))) as CodeGraph;
    expect(fromTs).toEqual(py(mode, "kuzu", uniqueNs(`conf_${mode}_py`)));
    const found = fromTs.relations.filter(([, , , , { resolution }]) => (how ? resolution === how : resolution));
    expect(found.length).toBe(count);
  });

  it.skipIf(!live.get("kuzu"))("kuzu: both languages link possible calls alike", async () => {
    const fromTs = (await ts("kuzu", uniqueNs("conf_may_call_ts"), (g) => codeGraph(g, MAY_CALL_FIXTURE))) as CodeGraph;
    expect(fromTs).toEqual(py("code_may_call", "kuzu", uniqueNs("conf_may_call_py")));
    const found = fromTs.relations.filter((r) => r[2] === "MAY_CALL").map((r) => r[4].resolution);
    expect(["event", "field"].map((how) => found.filter((one) => one === how).length)).toEqual([19, 18]);
  });

  it.skipIf(!live.get("kuzu"))("kuzu: both languages take the calls a SCIP index settles alike", async () => {
    const scip = [join(SCIP_FIXTURE, "index.scip")];
    const fromTs = (await ts("kuzu", uniqueNs("conf_scip_ts"), (g) => codeGraph(g, SCIP_FIXTURE, scip))) as CodeGraph;
    expect(fromTs).toEqual(py("code_scip", "kuzu", uniqueNs("conf_scip_py")));
    expect(fromTs.relations.filter((r) => r[4].resolution === "scip").length).toBe(6);
  });
});
