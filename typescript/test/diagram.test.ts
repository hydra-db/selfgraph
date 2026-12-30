import { readFileSync } from "node:fs";
import { join } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";
import { graphHtml } from "../src/diagram.js";
import {
  type Entity,
  type ImpactResult,
  type NeighborsResult,
  neighborsDot,
  neighborsMermaid,
  type PathResult,
  type Relation,
} from "../src/index.js";
import { buildCli, runCli, storedEntity, tempDir } from "./helpers.js";

const T = new Date("2025-01-01T00:00:00Z");
const FACTS = {
  entities: [
    { type: "Person", name: "Ada" },
    { type: "Person", name: "Bob" },
    { type: "Machine", name: "Engine" },
  ],
  relations: [
    { id: "relation:built", from_entity: "person:ada", type: "BUILT", to_entity: "machine:engine" },
    { id: "relation:knows", from_entity: "person:bob", type: "KNOWS", to_entity: "person:ada" },
  ],
};

const entity = (id: string, name: string): Entity =>
  storedEntity({ id, type: "Thing", name, created_at: T, updated_at: T });

const relation = (id: string, from: string, type: string, to: string): Relation => ({
  warnings: [],
  outcome: null,
  id,
  revision: 1,
  from_entity: from,
  type,
  to_entity: to,
  properties: {},
  event_time: null,
  created_at: T,
  is_current: true,
  source_count: 0,
  invalidated_at: null,
  invalidated_by: null,
  invalidated_known_at: null,
  invalidated_reason: null,
  relevance: null,
  relevance_at: null,
  certified_at: null,
  certified_by: null,
  certifications: [],
  corrections: [],
});

describe("diagram labels", () => {
  it("escapes script tags and every less-than sign in embedded HTML JSON", () => {
    const html = graphHtml({
      entities: [entity("thing:a", "see <!--<script> tag")],
      relations: [],
      preferences: [],
      decisions: [],
      context_records: [
        {
          kind: "relation",
          id: "relation:r",
          text: "Ada works here",
          labels: ["certified"],
          n: null,
          source_id: null,
          source_version: null,
          source_ids: [],
        },
      ],
      evidence: [
        {
          n: 1,
          kind: "relation",
          id: "relation:r",
          text: "</script><p>quote",
          source_id: "source:1",
          source_version: "v1",
          source_ids: ["source:1"],
        },
      ],
    });
    const data = html.split("const data=")[1]!.split(",svg=document")[0]!;
    expect(data).not.toContain("<");
    expect(data).toContain('"name": "see \\u003c!--\\u003cscript> tag"');
    expect(html).not.toContain("</script><p>quote");
    for (const token of ["source:1", "viewBox", "typeColor", "marksOf"]) expect(html).toContain(token);
  });

  it("escapes labels, marks truncated walks, and refuses retrieve results", () => {
    const odd = entity("thing:odd", 'A "q" [b] (c) {d} | #1 <i> & `t` \\ x\ny\rz');
    const uni = entity("thing:uni", "Zoë 東京 🚀");
    const result: NeighborsResult = {
      start: odd,
      neighbors: [{ entity: uni, distance: 1 }],
      relations: [relation("relation:r", "thing:odd", "SEES", "thing:uni")],
      truncated: true,
    };
    const mmd = neighborsMermaid(result).split("\n");
    const dot = neighborsDot(result).split("\n");
    expect(mmd[1]).toContain("%% truncated:");
    expect(dot[1]).toContain("// truncated:");
    expect(mmd.slice(2, 4)).toEqual([
      '    n0["A #34;q#34; #91;b#93; #40;c#41; #123;d#125; #124; #35;1 #60;i#62; #38; #96;t#96; \\ x#10;y#13;z (Thing)"]',
      '    n1["Zoë 東京 🚀 (Thing)"]',
    ]);
    expect(dot.slice(2, 4)).toEqual([
      '    "n0" [label="A \\"q\\" [b] (c) {d} | #1 <i> & `t` \\\\ x\\ny\\rz (Thing)", style=bold];',
      '    "n1" [label="Zoë 東京 🚀 (Thing)"];',
    ]);
    const hidden: NeighborsResult = {
      start: entity("thing:h", "abc\u202edef\u200bg 👩\u200d💻"),
      neighbors: [],
      relations: [],
      truncated: false,
    };
    expect(neighborsMermaid(hidden).split("\n")[1]).toBe('    n0["abc#8238;def#8203;g 👩\u200d💻 (Thing)"]');
    expect(neighborsDot(hidden).split("\n")[1]).toBe(
      '    "n0" [label="abc\\\\u202edef\\\\u200bg 👩\u200d💻 (Thing)", style=bold];',
    );
    for (const draw of [neighborsMermaid, neighborsDot]) {
      expect(() => draw({ query: "Ada", seeds: [], context: "" } as never)).toThrow(
        "a diagram needs a neighbors or find_path result, got object",
      );
    }
  });
});

describe("built CLI --format", () => {
  beforeAll(buildCli);
  const dir = tempDir("sg-diagram-");
  const kuzu = ["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", "diagram"];
  const cli = (args: string[], input?: string) => runCli([...kuzu, ...args], { input });

  it("prints neighbors, path, export, and HTML view with script escaping and history cutoff", () => {
    const rich = {
      ...FACTS,
      relations: [
        {
          id: "relation:built",
          from_entity: "person:ada",
          type: "BUILT",
          to_entity: "machine:engine",
          event_time: "2024-06-01T00:00:00Z",
          evidence: [{ source_id: "src:1", quote: "Ada built </script><p>Engine" }],
        },
        FACTS.relations[1],
      ],
    };
    expect(cli(["insert", "facts", "-"], JSON.stringify(rich)).code).toBe(0);
    expect(cli(["neighbors", "person:ada", "--format", "mermaid"]).out).toContain("flowchart LR");
    expect(cli(["neighbors", "person:ada", "--format", "dot"]).out).toContain("digraph {");
    expect(cli(["neighbors", "person:ada"]).out).toMatchObject({ start: { id: "person:ada" } });
    expect(cli(["path", "person:bob", "machine:engine", "--format", "mermaid"]).out).toContain("class n0 finish");
    expect(cli(["export", "mermaid", "-", "--type", "Person", "--depth", "1", "--max-nodes", "2"]).out).not.toContain(
      "Engine (Machine)",
    );
    expect(cli(["export", "dot", "-", "--query", "Ada", "--depth", "1"]).out).toContain("Ada (Person)");
    const htmlPath = join(dir, "view.html");
    expect(cli(["view", "--out", htmlPath]).code).toBe(0);
    const html = readFileSync(htmlPath, "utf8");
    expect(html).not.toContain("</script><p>Engine");
    expect(html).toContain("Ada built \\u003c/script>\\u003cp>Engine");
    expect(cli(["view", "--out", htmlPath, "--known-at", "2000-01-01"]).code).toBe(0);
    expect(readFileSync(htmlPath, "utf8")).not.toContain("Ada");
  });

  it("filters walks with --relation-type, warns on --type alias, and rejects invalid format or paths", () => {
    const walks: [string, string[], (out: unknown) => string[], string[]][] = [
      [
        "neighbors",
        ["neighbors", "person:ada"],
        (out) => (out as NeighborsResult).neighbors.map((n) => n.entity.id),
        ["person:bob"],
      ],
      [
        "path",
        ["path", "person:bob", "person:ada"],
        (out) => (out as PathResult).steps.map((s) => s.relation.id),
        ["relation:knows"],
      ],
      [
        "code impact",
        ["code", "impact", "person:ada"],
        (out) => (out as ImpactResult).reached.map((n) => n.entity.id),
        ["person:bob"],
      ],
    ];
    for (const [command, walk, read, expected] of walks) {
      const exact = cli([...walk, "--relation-type", "KNOWS"]);
      expect([exact.code, read(exact.out), exact.err]).toEqual([0, expected, ""]);
      const alias = cli([...walk, "--type", "KNOWS"]);
      expect([alias.code, read(alias.out), alias.err]).toEqual([
        0,
        expected,
        `warning: ${command} --type filters relation types and is deprecated; use --relation-type\n`,
      ]);
    }
    const badFmt = cli(["neighbors", "thing:a", "--format", "svg"]);
    expect([badFmt.code, badFmt.err.includes("field: format")]).toEqual([2, true]);
    for (const [argv, message, command] of [
      [["export", "mermaid", "--max-nodes", "0"], "--max-nodes must be >= 1, got 0", "selfgraph export mermaid"],
      [["view", "--query", ""], "query cannot be empty", "selfgraph view"],
    ] as const) {
      const res = cli([...argv]);
      expect([
        res.code,
        res.err.startsWith(`error[invalid_argument]: ${message}\n`),
        res.err.includes(`command: ${command}\n`),
      ]).toEqual([2, true, true]);
    }
    expect(cli(["export", "mermaid", dir]).err).toContain("cannot write the diagram");
    expect(cli(["view", "--out", dir]).err).toContain("cannot write the graph view");
  });
});
