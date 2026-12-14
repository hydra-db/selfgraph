import { join } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";
import {
  type Entity,
  type ImpactResult,
  type NeighborsResult,
  neighborsDot,
  neighborsMermaid,
  type PathResult,
  type Relation,
  type SelfGraph,
} from "../src/index.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir } from "./helpers.js";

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
const NEAR_MERMAID = `flowchart LR
    n0["Engine (Machine)"]
    n1["Ada (Person)"]
    n2["Bob (Person)"]
    n1 -->|"BUILT"| n0
    n2 -->|"KNOWS"| n1
    classDef start stroke-width:3px
    class n1 start`;
const NEAR_DOT = `digraph {
    "n0" [label="Engine (Machine)"];
    "n1" [label="Ada (Person)", style=bold];
    "n2" [label="Bob (Person)"];
    "n1" -> "n0" [label="BUILT"];
    "n2" -> "n1" [label="KNOWS"];
}`;
const PATH_MERMAID = `flowchart LR
    n0["Engine (Machine)"]
    n1["Ada (Person)"]
    n2["Bob (Person)"]
    n1 -->|"BUILT"| n0
    n2 -->|"KNOWS"| n1
    classDef start stroke-width:3px
    class n2 start
    classDef finish stroke-width:3px,stroke-dasharray:5 5
    class n0 finish`;
const PATH_DOT = `digraph {
    "n0" [label="Engine (Machine)", peripheries=2];
    "n1" [label="Ada (Person)"];
    "n2" [label="Bob (Person)", style=bold];
    "n1" -> "n0" [label="BUILT"];
    "n2" -> "n1" [label="KNOWS"];
}`;

const entity = (id: string, name: string): Entity => ({
  warnings: [],
  outcome: null,
  id,
  type: "Thing",
  name,
  aliases: [],
  external_ids: {},
  properties: {},
  source_count: 0,
  created_at: T,
  updated_at: T,
  relevance: null,
  relevance_at: null,
  placeholder: false,
});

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
  relevance: null,
  relevance_at: null,
  certified_at: null,
  certified_by: null,
  certifications: [],
  corrections: [],
});

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "diagram");
  const graph = async (): Promise<SelfGraph> => {
    const g = open();
    await g.insert.facts(FACTS);
    return g;
  };

  it("renders neighbors as Mermaid and DOT in id order with the start marked", async () => {
    const near = await (await graph()).neighbors("person:ada");
    expect(neighborsMermaid(near)).toBe(NEAR_MERMAID);
    expect(neighborsDot(near)).toBe(NEAR_DOT);
  });

  it("renders a path's steps with the start and end marked", async () => {
    const g = await graph();
    const path = await g.findPath("person:bob", "machine:engine");
    expect(neighborsMermaid(path)).toBe(PATH_MERMAID);
    expect(neighborsDot(path)).toBe(PATH_DOT);
    const lost = await g.findPath("machine:engine", "person:bob", { direction: "out" });
    expect(lost.found).toBe(false);
    expect(neighborsDot(lost)).toBe(
      [
        "digraph {",
        '    "n0" [label="Engine (Machine)", style=bold];',
        '    "n1" [label="Bob (Person)", peripheries=2];',
        "}",
      ].join("\n"),
    );
  });
}

describe("diagram labels", () => {
  it("escapes quotes, brackets, and newlines and keeps unicode", () => {
    const odd = entity("thing:odd", 'A "q" [b] (c) {d} | #1 <i> & `t` \\ x\ny\rz');
    const uni = entity("thing:uni", "Zoë 東京 🚀");
    const result: NeighborsResult = {
      start: odd,
      neighbors: [{ entity: uni, distance: 1 }],
      relations: [relation("relation:r", "thing:odd", "SEES", "thing:uni")],
      truncated: false,
    };
    expect(neighborsMermaid(result).split("\n").slice(1, 3)).toEqual([
      '    n0["A #34;q#34; #91;b#93; #40;c#41; #123;d#125; #124; #35;1 #60;i#62; #38; #96;t#96; \\ x#10;y#13;z (Thing)"]',
      '    n1["Zoë 東京 🚀 (Thing)"]',
    ]);
    expect(neighborsDot(result).split("\n").slice(1, 3)).toEqual([
      '    "n0" [label="A \\"q\\" [b] (c) {d} | #1 <i> & `t` \\\\ x\\ny\\rz (Thing)", style=bold];',
      '    "n1" [label="Zoë 東京 🚀 (Thing)"];',
    ]);
  });

  it("renders empty neighbors as the start alone and skips relations off the result", () => {
    const start = entity("thing:a", "a");
    const empty: NeighborsResult = {
      start,
      neighbors: [],
      relations: [relation("relation:x", "thing:a", "LINKS", "thing:z")],
      truncated: false,
    };
    expect(neighborsMermaid(empty)).toBe(
      ["flowchart LR", '    n0["a (Thing)"]', "    classDef start stroke-width:3px", "    class n0 start"].join("\n"),
    );
    expect(neighborsDot(empty)).toBe('digraph {\n    "n0" [label="a (Thing)", style=bold];\n}');
    const self: PathResult = { start, end: start, found: true, steps: [] };
    expect(neighborsDot(self)).toBe(
      ["digraph {", '    "n0" [label="a (Thing)", style=bold, peripheries=2];', "}"].join("\n"),
    );
  });
});

describe("built CLI --format", () => {
  beforeAll(buildCli);
  const dir = tempDir("sg-diagram-");
  const kuzu = ["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", "diagram"];
  const cli = (args: string[], input?: string) => runCli([...kuzu, ...args], { input });

  it("prints neighbors and path as JSON, Mermaid, or DOT", () => {
    expect(cli(["insert", "facts", "-"], JSON.stringify(FACTS)).code).toBe(0);
    expect(cli(["neighbors", "person:ada", "--format", "mermaid"]).out).toBe(`${NEAR_MERMAID}\n`);
    expect(cli(["neighbors", "person:ada", "--format", "dot"]).out).toBe(`${NEAR_DOT}\n`);
    expect(cli(["neighbors", "person:ada", "--format", "json"]).out).toMatchObject({ start: { id: "person:ada" } });
    expect(cli(["neighbors", "person:ada"]).out).toMatchObject({ start: { id: "person:ada" } });
    const path = ["path", "person:bob", "machine:engine"];
    expect(cli([...path, "--format", "mermaid"]).out).toBe(`${PATH_MERMAID}\n`);
    expect(cli([...path, "--format", "dot"]).out).toBe(`${PATH_DOT}\n`);
    expect(cli(path).out).toMatchObject({ found: true });
  });

  it("filters a walk with --relation-type and warns on the deprecated --type alias", () => {
    expect(cli(["insert", "facts", "-"], JSON.stringify(FACTS)).code).toBe(0);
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
      expect([alias.code, read(alias.out)]).toEqual([0, expected]);
      expect(alias.err).toBe(
        `warning: ${command} --type filters relation types and is deprecated; use --relation-type\n`,
      );
    }
  });

  it("rejects an unknown format with a coded error", () => {
    for (const command of [
      ["neighbors", "thing:a"],
      ["path", "thing:a", "thing:b"],
    ]) {
      const res = cli([...command, "--format", "svg"]);
      expect(res.code).toBe(2);
      expect(res.err).toMatch(/^error\[invalid_argument\]: --format got 'svg'; choose from json, mermaid, dot\n/);
      expect(res.err).toContain("field: format");
    }
  });
});

await forEachStore("neighbors and path diagrams", suite);
