import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";
import { buildParser } from "../src/cli.js";
import { WARNING_HINTS } from "../src/errors.js";
import {
  A_KNOWS_B,
  ANN_AT_ACME,
  buildCli,
  CLEAN_ENV,
  CLI,
  cleanCli as cli,
  cliError,
  SINGLE_EMPLOYER,
  tempDir,
} from "./helpers.js";

const dir = tempDir("sg-cli-more-");

beforeAll(buildCli);

describe("built CLI against Kuzu, continued", () => {
  const kuzu = ["--store", "kuzu", "--uri", join(dir, "cli.kuzu")];
  const seed = (ns: string[], ...names: string[]) => {
    for (const name of names) cli([...kuzu, ...ns, "entity", "create", "--name", name, "--type", "T"]);
  };

  it("exits 2 on bad command input with a message in CLI words", () => {
    const noLlm = { SELFGRAPH_LLM_PROVIDER: "", SELFGRAPH_LLM_MODEL: "", SELFGRAPH_RESOLVER: "" };
    for (const [args, message, env] of [
      [["retrieve", "x", "--depth", "abc"], "--depth expects an integer, got 'abc'"],
      [["retrieve", "x", "--depth", "-1", "--k", "0", "--budget-tokens", "0"], "depth must be >= 0, got -1"],
      [["retrieve", "x", "--k", "0"], "k must be >= 1, got 0"],
      [["insert", "facts", join(dir, "nofile.json")], "cannot read"],
      [["insert", "text", ""], "text cannot be empty or whitespace"],
      [["insert", "text", "  "], "text cannot be empty or whitespace"],
      [["insert", "text", "Ann.", "--metadata", "nope"], "--metadata expects KEY=VALUE, got 'nope'"],
      [["insert", "text", "Ann.", "--metadata", "{notjson"], "invalid JSON in --metadata"],
      [["insert", "text", "Ann.", "--metadata", '{"n": Infinity}'], "invalid JSON in --metadata"],
      [
        ["entity", "create", "--name", "a", "--type", "T", "--prop", '{"x":1}'],
        `--prop expects KEY=VALUE, got '{"x":1}'`,
      ],
      [["entity", "get", "t:a", "--bogus"], "error[invalid_argument]: unknown option '--bogus'"],
      [["relations"], "unknown command 'relations'"],
      [["query", "RETURN $a AS a, '$b' AS b"], "missing parameter $a"],
      [["maintenance", "decay", "--now", "soon"], "invalid now: 'soon' is not an ISO 8601 date or time"],
      [["maintenance", "prune"], "prune needs min_relevance, older_than, orphaned, or retired_before"],
      [["maintenance", "prune", "--older-than", "2999-01-01"], "older_than 2999-01-01T00:00:00Z is in the future"],
      [["schema", "export", "--to", "neo4j"], "no schema set; pass --schema FILE or SELFGRAPH_SCHEMA"],
      [["--schema-mode", "strict", "entity", "list"], "schema_mode 'strict' needs a schema"],
      [["--resolver", "fuzzier", "init"], "--resolver got 'fuzzier'; choose from exact, default, fuzzy, llm"],
      [["--resolver", "llm", "entity", "list"], "pass --llm-provider and --llm-model (or SELFGRAPH_LLM_*)", noLlm],
    ] as Array<[string[], string, Record<string, string>?]>) {
      const res = cli([...kuzu, ...args], { env });
      expect([res.code, res.err], args.join(" ")).toEqual([2, expect.stringContaining(message)]);
      expect(res.err).not.toMatch(/isoformat|SelfGraph options/);
    }
    expect(cli([...kuzu, "retrieve", "x", "--k", "0"]).err).toBe(
      cliError("invalid_argument", "k must be >= 1, got 0", "selfgraph retrieve", "k"),
    );
    const bad = cli([...kuzu, "insert", "facts", "-"], {
      input: JSON.stringify({ entities: [{ type: "P" }, { name: 3, type: "P" }] }),
    });
    expect(bad.err).toBe(
      cliError(
        "invalid_argument",
        "invalid facts:\n  entities[0].name: field required\n  entities[1].name: expected string",
        "selfgraph insert facts",
        "entities[0].name",
      ),
    );
  });

  it("reports unknown flags, missing arguments, and unknown commands with the Python CLI's coded error", () => {
    const actions = "create, delete, evidence, find, get, list, merge, merges, retype, unmerge, update";
    for (const [args, message, command, field] of [
      [
        ["relation", "list", "--from-entity", "person:ann"],
        "unknown option '--from-entity'",
        "relation list",
        "from_entity",
      ],
      [["entity", "list", "--limt", "5"], "unknown option '--limt'; did you mean '--limit'?", "entity list", "limt"],
      [["--bogus=1", "entity", "list"], "unknown option '--bogus'", "entity list", "bogus"],
      [["entity", "create"], "the following arguments are required: --name, --type", "entity create"],
      [["entity", "get", "--bogus"], "the following arguments are required: id", "entity get"],
      [["relation", "certify"], "the following arguments are required: id, --by", "relation certify"],
      [["check-answerable"], "the following arguments are required: question", "check-answerable"],
      [["code", "index"], "the following arguments are required: DIRECTORY", "code index"],
      [["entity", "list", "--limit"], "expected one argument", "entity list", "limit"],
      [["entity", "create", "--name", "--type", "T"], "expected one argument", "entity create", "name"],
      [["relation", "list", "--", "extra"], "unexpected argument 'extra'", "relation list"],
      [["schema", "--bogus"], "unknown option '--bogus'", "schema", "bogus"],
      [["--bogus", "entity", "create", "--name", "A"], "the following arguments are required: --type", "entity create"],
      [["relation", "list", "extra"], "unexpected argument 'extra'", "relation list"],
      [["entity", "frobnicate"], `unknown command 'frobnicate'; choose from ${actions}`, "entity"],
      [["entity"], `missing command; choose from ${actions}`, "entity"],
    ] as Array<[string[], string, string, string?]>) {
      const res = cli([...kuzu, ...args]);
      expect([res.code, res.out, res.err], args.join(" ")).toEqual([
        2,
        "",
        cliError("invalid_argument", message, `selfgraph ${command}`, field),
      ]);
    }
    expect(cli([...kuzu, "entity", "list", "--store"]).err).toBe(
      cliError("invalid_setting", "expected one argument", "selfgraph entity list", "store"),
    );
    expect(cli(["--help"])).toMatchObject({ code: 0, err: "" });
    expect(cli(["entity", "create", "--help"])).toMatchObject({ code: 0, err: "" });
    expect(cli(["--version"])).toMatchObject({ code: 0, err: "" });
  });

  it("fails get of a missing id like delete", () => {
    for (const resource of ["entity", "relation", "preference", "decision"]) {
      const missing = resource === "entity" ? "x:missing" : `${resource}:missing`;
      const res = cli([...kuzu, resource, "get", missing]);
      expect(res.code).toBe(1);
      expect(res.out).toBe("");
      expect(res.err).toContain(`'${missing}' does not exist`);
      for (const action of resource === "entity" ? [] : ["get", "delete"]) {
        const bad = cli([...kuzu, resource, action, "my-id"]);
        expect(bad.code).toBe(2);
        expect(bad.err).toContain(`${resource} id must start with '${resource}:', got 'my-id'`);
      }
    }
  });

  it("reads insert text '-' from stdin and dates text and facts inserts with an event time", () => {
    const res = cli([...kuzu, "insert", "text", "-", "--event-time", "2024-01-02T03:04:05+00:00"], {
      input: "Acme Corp hired Jane Doe.",
    });
    expect(res.code).toBe(0);
    const out = res.out as { entities: Array<{ name: string }>; relations: Array<{ event_time: string }> };
    expect(out.entities.map((e) => e.name)).toEqual(expect.arrayContaining(["Acme Corp", "Jane Doe"]));
    expect(out.relations.length).toBeGreaterThan(0);
    for (const r of out.relations) expect(r.event_time).toBe("2024-01-02T03:04:05Z");
    const facts = cli([...kuzu, "--namespace", "cli_dated", "insert", "facts", "-", "--event-time", "2020-05-01"], {
      input: JSON.stringify(A_KNOWS_B),
    }).out as { relations: Array<{ event_time: string }> };
    expect(facts.relations[0]!.event_time).toBe("2020-05-01T00:00:00Z");
    const basic = cli([...kuzu, "--namespace", "cli_dated", "insert", "text", "Acme acquired Globex."], {
      env: { SELFGRAPH_LLM_PROVIDER: "", SELFGRAPH_LLM_MODEL: "" },
    });
    expect(basic.err).toContain("for model-based extraction, pass --llm-provider and --llm-model");
    expect(JSON.stringify(basic.out)).not.toContain("SelfGraph options");
  });

  it("sets, keeps, and clears decision fields, and rejects empty updates", () => {
    const ns = ["--namespace", "cli_update"];
    seed(ns, "a", "b", "c");
    const rel = (cli([...kuzu, ...ns, "relation", "create", "t:a", "KNOWS", "t:b"]).out as { id: string }).id;
    const correct = ["relation", "correct", rel, "--event-time", "2022-01-01", "--revision", "1"];
    const corrected = cli([...kuzu, ...ns, ...correct]);
    expect(corrected.out).toMatchObject({ relation: { event_time: "2022-01-01T00:00:00Z" }, changed: [] });
    const pref = (cli([...kuzu, ...ns, "preference", "create", "t:a", "likes", "t:b"]).out as { id: string }).id;
    const decision = (...args: string[]) => cli([...kuzu, ...ns, "decision", ...args]);
    const update = (...args: string[]) => decision("update", "decision:d", ...args);
    const created = decision(
      ...["create", "D", "--id", "decision:d", "--step", rel, "--summary", "s", "--rationale", "r", "--actor", "t:a"],
      ...["--alternative", "t:c", "--event-time", "2024-05-06T00:00:00+00:00"],
    );
    expect(created.out).toMatchObject({ alternative_entities: ["t:c"], event_time: "2024-05-06T00:00:00Z" });
    const moved = { alternative_entities: ["t:a", "t:b"], event_time: "2023-01-01T00:00:00Z" };
    const event = ["--event-time", "2023-01-01T00:00:00+00:00"];
    expect(update("--alternative", "t:a", "--alternative", "t:b", ...event).out).toMatchObject(moved);
    expect(update("--title", "D2").out).toMatchObject(moved);
    for (const args of [
      ["entity", "update", "t:a"],
      ["relation", "update", rel],
      ["preference", "update", pref],
      ["decision", "update", "decision:d"],
    ]) {
      const res = cli([...kuzu, ...ns, ...args]);
      expect(res.code).toBe(2);
      expect(res.err).toContain("nothing to update");
    }
    expect(update("--summary", "x", "--clear", "summary").err).toContain(
      "decisions.update cannot both set and clear 'summary'",
    );
    const cleared = update("--clear", "summary", "--clear", "actor_entity");
    expect(cleared.out).toMatchObject({ summary: null, actor_entity: null, rationale: "r" });
    expect(update("--clear", "event_time").out).toMatchObject({ event_time: null });
    const noAlternatives = update("--clear", "alternative_entities");
    expect(noAlternatives.out).toMatchObject({ alternative_entities: [], steps: [{ relation_id: rel }] });
    expect(update("--clear", "steps").out).toMatchObject({ steps: [] });
    expect(decision("create", "No steps").out).toMatchObject({ steps: [] });
  });

  it("merges with --resolver and reverses with entity unmerge", () => {
    const ns = ["--namespace", "cli_resolution"];
    const robert = JSON.stringify({ entities: [{ type: "Person", name: "Robert", aliases: ["Bob"] }] });
    expect(cli([...kuzu, ...ns, "insert", "facts", "-"], { input: robert }).code).toBe(0);
    const bob = JSON.stringify({ entities: [{ type: "Person", name: "Bob" }] });
    const res = cli([...kuzu, ...ns, "insert", "facts", "-", "--resolver", "default"], { input: bob });
    const mergeId = (res.out as { merges: Array<{ id: string }> }).merges[0]!.id;
    const listed = cli([...kuzu, ...ns, "entity", "merges", "person:robert"]).out as { items: Array<{ id: string }> };
    expect(listed.items.map((m) => m.id)).toEqual([mergeId]);
    const out = cli([...kuzu, ...ns, "entity", "unmerge", mergeId]).out as { entity: { id: string } };
    expect(out.entity.id).toBe("person:bob");
  });

  it("finds entities by name or alias with entity find", () => {
    const ns = ["--namespace", "cli_find"];
    cli([...kuzu, ...ns, "entity", "create", "--name", "Ann Lee", "--type", "Person", "--alias", "Ann"]);
    cli([...kuzu, ...ns, "entity", "create", "--name", "Ann", "--type", "Company"]);
    const hits = (args: string[]) =>
      (cli([...kuzu, ...ns, "entity", "find", ...args]).out as Array<{ entity: { id: string }; matched: string }>).map(
        (m) => [m.entity.id, m.matched],
      );
    expect(hits(["ANN"])).toEqual([
      ["company:ann", "name"],
      ["person:ann-lee", "alias"],
    ]);
    expect(hits(["ann", "--type", "person", "--limit", "1"])).toEqual([["person:ann-lee", "alias"]]);
    expect(hits(["Anne Lee", "--fuzzy"])).toEqual([["person:ann-lee", "similarity"]]);
    cli([...kuzu, ...ns, "entity", "update", "company:ann", "--external-id", "crm=42"]);
    expect(hits(["--external-id", "crm=42"])).toEqual([["company:ann", "external_id"]]);
    const bad = cli([...kuzu, ...ns, "entity", "find", "ann", "--limit", "0"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("limit must be >= 1, got 0");
  });

  it("plans maintenance unless --apply, and decays relevance", () => {
    const ns = ["--namespace", "cli_maintenance"];
    const run = (...args: string[]) => cli([...kuzu, ...ns, "maintenance", ...args]);
    for (const action of [["decay"], ["prune", "--min-relevance", "0.1"], ["dedupe-relations"]]) {
      expect(run(...action).code).toBe(0);
    }
    seed(ns, "A");
    const soon = new Date(Date.now() + 40_000).toISOString();
    const plan = run("prune", "--older-than", soon);
    expect(plan.out).toMatchObject({ dry_run: true, entity_ids: ["t:a"] });
    expect(plan.out).not.toHaveProperty("deleted");
    const dedupe = run("dedupe-relations");
    expect(dedupe.out).toMatchObject({ dry_run: true, groups: [] });
    expect(dedupe.out).not.toHaveProperty("deleted");
    const unscored = run("prune", "--min-relevance", "0.5");
    expect(unscored.err).toBe("");
    expect((unscored.out as { note: string }).note).toMatch(/run maintenance decay --apply first$/);
    const decay = run("decay", "--half-life-days", "7", "--apply");
    expect(decay.out).toMatchObject({ dry_run: false, updated_entities: 1 });
    const applied = run("prune", "--older-than", soon, "--apply");
    expect(applied.out).toMatchObject({ dry_run: false, deleted: { deleted_entities: 1 } });
  });

  it("pages evidence and takes the parity flags", () => {
    const ns = [...kuzu, "--namespace", "cli_parity"];
    for (const source of ["s1", "s2"]) {
      expect(
        cli([...ns, "insert", "facts", "-", "--source-id", source], { input: JSON.stringify(A_KNOWS_B) }).code,
      ).toBe(0);
    }
    type EvidencePage = { items: Array<{ source_id: string; quote: string | null }>; next_cursor: string | null };
    const first = cli([...ns, "entity", "evidence", "t:a", "--limit", "1"]).out as EvidencePage;
    const rest = cli([...ns, "entity", "evidence", "t:a", "--cursor", first.next_cursor!]).out as EvidencePage;
    expect([...first.items, ...rest.items].map((e) => e.source_id).sort()).toEqual(["s1", "s2"]);
    const evidence = '{"source_id": "doc-1", "quote": "A knows B"}';
    const id = "relation:ab";
    expect(cli([...ns, "relation", "update", id, "--set", "w=2", "--evidence", evidence]).code).toBe(0);
    const ev = cli([...ns, "relation", "evidence", id]).out as EvidencePage;
    expect(Object.fromEntries(ev.items.map((e) => [e.source_id, e.quote]))).toEqual({
      s1: null,
      s2: null,
      "doc-1": "A knows B",
    });
    const versions = cli([...ns, "relation", "versions", id, "--oldest-first"]).out as Array<{ revision: number }>;
    expect(versions.map((v) => v.revision)).toEqual([1, 2]);
    const updated = cli([...ns, "relation", "update", id, "--prop", "v=3", "--remove-prop", "w"]);
    expect(updated.out).toMatchObject({ properties: { v: 3 } });
    const note = '{"source_id": "doc-2", "quote": "A no longer knows B"}';
    expect(cli([...ns, "relation", "end", id, "--evidence", note]).out).toMatchObject({
      is_current: false,
      invalidated_by: null,
      source_count: 4,
    });
    const endEv = cli([...ns, "relation", "evidence", id]).out as EvidencePage;
    expect(endEv.items.map((e) => e.quote)).toContain("A no longer knows B");
    const retrieved = cli([...ns, "retrieve", "who", "knows", "B", "--k", "5"]).out as { query: string };
    expect(retrieved.query).toBe("who knows B");
    const context = cli([...ns, "retrieve", "A", "--context-only"]);
    expect(context.code).toBe(0);
    expect(typeof context.out === "string" && context.out.includes("A")).toBe(true);
    const text = cli([...ns, "insert", "text", "Ann met Bob.", "--metadata", "a=1", "--metadata", '{"b": "x"}']);
    expect(text.code).toBe(0);
    expect(cli([...ns, "query", "RETURN $a AS a", "--param", "a=1", "--param", "b=2"]).out).toMatchObject({
      rows: [{ a: 1 }],
    });
  });

  it("imports and exports Neo4j graph schemas and warns about unknown types", () => {
    const neo = {
      node_types: [
        { label: "Person", description: "", properties: [{ name: "name", type: "STRING", description: "" }] },
      ],
      relationship_types: [{ label: "KNOWS", description: "", properties: [] }],
      patterns: [["Person", "KNOWS", "Person"]],
      constraints: [{ type: "EXISTENCE", property_names: ["name"], node_type: "Person" }],
    };
    const imported = cli([...kuzu, "schema", "import", "--from", "neo4j", "-"], { input: JSON.stringify(neo) });
    expect(imported.code).toBe(0);
    expect(imported.out).toMatchObject({ entities: [{ name: "Person" }], relations: [{ type: "KNOWS" }] });
    const path = join(dir, "schema.json");
    writeFileSync(path, JSON.stringify(imported.out));
    expect(cli([...kuzu, "--schema", path, "schema", "export", "--to", "neo4j"]).out).toEqual(neo);
    const none = cli([...kuzu, "schema"]);
    expect(none.out).toBeNull();
    expect(none.err).toContain("no schema set; pass --schema FILE or SELFGRAPH_SCHEMA");
    const bare = cli([...kuzu, "schema", "import", "-"], { input: JSON.stringify(neo) });
    expect(bare.out).toEqual(imported.out);
    expect(cli([...kuzu, "--schema", path, "schema", "export"]).out).toEqual(neo);

    const schema = JSON.stringify({ entities: [{ name: "Person" }] });
    expect(cli([...kuzu, "--schema", schema, "schema"]).out).toMatchObject({ entities: [{ name: "Person" }] });
    expect(cli([...kuzu, "schema", "import", "-"], { input: schema }).err).toContain(
      "looks like a SelfGraph schema, not a Neo4j one",
    );
    const warned = cli([...kuzu, "--namespace", "cli_warn", "--schema", schema, "insert", "facts", "-"], {
      input: JSON.stringify({
        entities: [
          { name: "B", type: "Company" },
          { name: "C", type: "Company" },
        ],
      }),
    });
    expect(warned.err).toBe(
      "selfgraph: unknown_entity_type: entity company:b has unknown type 'Company'\n" +
        `hint: ${WARNING_HINTS.unknown_entity_type}\n` +
        "selfgraph: unknown_entity_type: entity company:c has unknown type 'Company'\n",
    );
    expect(warned.out).toMatchObject({ warnings: [{ code: "unknown_entity_type" }, { code: "unknown_entity_type" }] });
  });

  it("explains a retired relation on get and supersedes from now on create", () => {
    const schema = join(dir, "employer.json");
    writeFileSync(schema, JSON.stringify(SINGLE_EMPLOYER));
    const g = ["--store", "kuzu", "--uri", join(dir, "retired.kuzu"), "--schema", schema];
    const facts = join(dir, "ann.json");
    writeFileSync(facts, JSON.stringify(ANN_AT_ACME));
    expect(cli([...g, "insert", "facts", facts]).code).toBe(0);
    const made = cli([
      ...g,
      "relation",
      "create",
      "person:ann",
      "WORKS_AT",
      "company:globex",
      "--contradiction",
      "supersede",
    ]);
    expect(made.code).toBe(0);
    const acme = (
      cli([...g, "relation", "list", "--include-invalidated"]).out as {
        items: Array<{ id: string; invalidated_by: string | null }>;
      }
    ).items.find((r) => r.invalidated_by !== null);
    expect(acme?.invalidated_by).toBe((made.out as { id: string }).id);
    const res = cli([...g, "relation", "get", acme!.id]);
    expect(res.code).toBe(2);
    expect(res.err).toContain(
      `error[relation_invalidated]: relation ${acme!.id} was invalidated by ${acme!.invalidated_by} at `,
    );
    expect(res.err).toContain("; use relation versions or relation list --include-invalidated");
    const none = cli([...g, "relation", "versions", "relation:ghost"]);
    expect([none.code, none.err]).toEqual([
      1,
      cliError(
        "not_found",
        "Relation 'relation:ghost' does not exist in namespace 'default'",
        "selfgraph relation versions",
      ),
    ]);
  });

  it("takes connection flags after the subcommand and parses time flags", () => {
    const ns = ["--namespace", "cli_late"];
    expect(cli(["entity", "create", "--name", "A", "--type", "T", ...kuzu, ...ns]).code).toBe(0);
    expect(cli([...kuzu, "entity", "get", "t:a", ...ns]).out).toMatchObject({ id: "t:a" });
    expect(cli([...kuzu, ...ns, "entity", "get", "t:a", "--namespace", "other"]).code).toBe(1);
    seed(ns, "b");
    const event = ["--event-time", "2024-01-02T03:04:05Z"];
    const rel = cli([...kuzu, ...ns, "relation", "create", "t:a", "KNOWS", "t:b", ...event]);
    expect(rel.out).toMatchObject({ event_time: "2024-01-02T03:04:05Z" });
    expect(cli([...kuzu, ...ns, "retrieve", "A", "--as-of", "2000-01-01"]).code).toBe(0);
  });

  it("describes every subcommand, words maintenance and entity help, and prints each default once", () => {
    const program = buildParser();
    const sub = (name: string) => program.commands.find((c) => c.name() === name)!;
    for (const group of ["entity", "relation", "preference", "decision"]) {
      for (const c of sub(group).commands) expect(c.description(), `${group} ${c.name()}`).not.toBe("");
    }
    const option = (group: string, action: string, flag: string) =>
      sub(group)
        .commands.find((c) => c.name() === action)!
        .options.find((o) => o.long === flag)!.description;
    expect(sub("maintenance").description()).toBe("decay (score relevance), prune, or deduplicate relations");
    expect(option("entity", "list", "--name")).toBe("exact, case-sensitive match on the current name");
    expect(option("entity", "update", "--type")).toBe(
      "change the type's case or spacing only; use entity retype for a new type",
    );
    expect(option("relation", "update", "--remove")).toContain("ignored if absent");
    expect(option("entity", "create", "--prop")).toContain("KEY=VALUE, VALUE parsed as JSON");
    expect(option("preference", "update", "--clear")).toContain("strength, about_entity");
    const help = sub("retrieve").helpInformation();
    expect(help).toContain("(default: 3)");
    expect(help).not.toMatch(/\(default \d+\)/);
  });

  it("writes a large result through a pipe in full and exits quietly when the reader closes", () => {
    const ns = ["--namespace", "cli_pipe"];
    const entities = Array.from({ length: 600 }, (_, i) => ({
      type: "T",
      name: `Entity number ${i} with a long name`,
    }));
    expect(cli([...kuzu, ...ns, "insert", "facts", "-"], { input: JSON.stringify({ entities }) }).code).toBe(0);
    const args = [CLI, ...kuzu, ...ns, "entity", "list", "--limit", "1000"].map((a) => `'${a}'`).join(" ");
    const env = { ...process.env, ...CLEAN_ENV };
    const full = spawnSync("sh", ["-c", `'${process.execPath}' ${args} | wc -c`], { encoding: "utf8", env });
    expect(Number(full.stdout.trim())).toBeGreaterThan(65536);
    const closed = spawnSync(
      "bash",
      [
        "-c",
        `'${process.execPath}' ${args} | '${process.execPath}' -e 'process.stdin.destroy()'; echo "status=\${PIPESTATUS[0]}"`,
      ],
      {
        encoding: "utf8",
        env,
      },
    );
    expect(closed.stderr).toBe("");
    expect(closed.stdout.trim()).toBe("status=141");
  });

  it("reads '-' from a pipe whose writer sends the rest of its input later", () => {
    const ns = ["--namespace", "cli_slow_stdin"];
    const facts = JSON.stringify(A_KNOWS_B);
    const half = Math.floor(facts.length / 2);
    const writer = `process.stdout.write(${JSON.stringify(facts.slice(0, half))}); setTimeout(() => process.stdout.write(${JSON.stringify(facts.slice(half))}), 2500);`;
    const args = [CLI, ...kuzu, ...ns, "insert", "facts", "-"].map((a) => `'${a}'`).join(" ");
    const res = spawnSync(
      "sh",
      ["-c", `'${process.execPath}' -e '${writer.replaceAll("'", "'\\''")}' | '${process.execPath}' ${args}`],
      { encoding: "utf8", env: { ...process.env, ...CLEAN_ENV } },
    );
    expect(res.stderr).not.toContain("error[");
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).relations).toHaveLength(1);
  });
});
