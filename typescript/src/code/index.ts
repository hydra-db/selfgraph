import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { GraphAccess } from "../access.js";
import { ValidationError } from "../errors.js";
import { contentHash, sourceVersionId } from "../ids.js";
import type { Insert } from "../insert.js";
import { comparePy, pyRepr, utf8 } from "../internal/py.js";
import { now } from "../internal/time.js";
import { codeIndexAttributes, traced } from "../internal/tracing.js";
import { L_ENTITY, L_SOURCE_VERSION } from "../labels.js";
import {
  type ChangeImpactResult,
  type CodeFile,
  type CodeIndexResult,
  type CodeLimits,
  type CodeNotice,
  type CodeSkip,
  type CodeTotals,
  Extraction,
  type ImpactResult,
  type InsertWarning,
  parseOrThrow,
} from "../models.js";
import * as ops from "../ops.js";
import { type CodeImpactOptions, codeChangeImpact, codeImpact } from "../retrieval.js";
import { decodeEntity } from "../serde.js";
import { checkOptions, keyHint, keysOf, requireBool, typeName } from "../validate.js";
import { assignIds, type FileFacts, fileFacts } from "./facts.js";
import { checkRoots, limitsOf, walk } from "./files.js";
import { COMMIT_SOURCE, workTreeCommit } from "./git.js";
import { ignored, parseRules } from "./ignore.js";
import { LANGUAGES, languageFor } from "./languages.js";
import type { FileModel, ResolvedEdge } from "./model.js";
import { available, parseFile } from "./parse.js";
import { withRoots } from "./remote.js";
import { CONFIG_FILES, resolve } from "./resolve.js";

/**
 * Replace a file's per-relation fact_retired_by_source warnings with one that counts them.
 *
 * @param path (string): the file's source id.
 * @param warnings (InsertWarning[]): the warnings of the file's write or removal.
 * @param retired (number): how many relations the file retired.
 * @param reason (string): why, after the source id, such as "no longer states them".
 * @return (InsertWarning[]): the other warnings, then the count, if any relation was retired.
 */
function retiredNotes(path: string, warnings: InsertWarning[], retired: number, reason: string): InsertWarning[] {
  const kept = warnings.filter((w) => w.code !== "fact_retired_by_source");
  if (retired) {
    const noun = retired === 1 ? "1 relation was" : `${retired} relations were`;
    kept.push({
      code: "fact_retired_by_source",
      message: `${noun} retired: source ${path} ${reason}; its source_diff.retired lists them`,
      source_id: path,
      chunk_id: null,
      merge_id: null,
    });
  }
  return kept;
}

/**
 * Count a code index run: files by status, skipped files, stated entities and relations, and retirements.
 *
 * @param files (readonly CodeFile[]): each file's status.
 * @param skipped (readonly CodeSkip[]): the skipped files.
 * @return (CodeTotals): the totals.
 */
function totalsOf(files: readonly CodeFile[], skipped: readonly CodeSkip[]): CodeTotals {
  const statuses: Record<string, number> = { added: 0, updated: 0, unchanged: 0, removed: 0 };
  for (const entry of files) statuses[entry.status]! += 1;
  return {
    files: statuses,
    skipped: skipped.length,
    entities: files.reduce((sum, f) => sum + f.entities, 0),
    relations: files.reduce((sum, f) => sum + f.relations, 0),
    retired: files.reduce((sum, f) => sum + (f.source_diff?.retired.length ?? 0), 0),
  };
}

export interface CodeIndexOptions {
  ref?: string | null;
  languages?: readonly string[] | null;
  ignore?: readonly string[] | null;
  limits?: Partial<CodeLimits> | null;
  remove_missing?: boolean;
}

const CONFIG_BYTES = 262_144;
const KEPT_SKIPS = new Set(["not_selected", "no_grammar", "grammar_missing"]);
const INDEX_KEYS = keysOf<CodeIndexOptions>({
  ref: true,
  languages: true,
  ignore: true,
  limits: true,
  remove_missing: true,
});

/**
 * Validate an optional list of strings.
 *
 * @param name (string): the argument name, for the error.
 * @param value (unknown): the value.
 * @return (string[] | null): a copy of the list, or null.
 */
function strings(name: string, value: unknown): string[] | null {
  if (value == null) return null;
  if (!Array.isArray(value)) throw new ValidationError(`${name} must be a list of strings, got ${typeName(value)}`);
  for (const item of value) {
    if (typeof item !== "string") {
      throw new ValidationError(`${name} must be a list of strings, got an item of type ${typeName(item)}`);
    }
  }
  return [...value];
}

/**
 * Read the project files that guide resolution at the top of each root: tsconfig.json, jsconfig.json, package.json,
 * go.mod, and Cargo.toml.
 *
 * @param roots (string[]): the real root paths.
 * @return (Promise<Record<string, string>[]>): per root, each such file that is a regular UTF-8 file within the size bound.
 */
async function configsOf(roots: string[]): Promise<Record<string, string>[]> {
  const out: Record<string, string>[] = [];
  for (const root of roots) {
    const found: Record<string, string> = {};
    for (const name of CONFIG_FILES) {
      try {
        const path = join(root, name);
        const info = await lstat(path);
        if (!info.isFile() || info.size > CONFIG_BYTES) continue;
        found[name] = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(path));
      } catch {}
    }
    out.push(found);
  }
  return out;
}

export class Code {
  constructor(
    private readonly graph: GraphAccess,
    private readonly insert: Insert,
  ) {}

  /**
   * Follow calls from a code entity transitively: what reaches it, or what it reaches, nearest first.
   *
   * @param entityId (string): the declaration or file to start from.
   * @param options (CodeImpactOptions): direction ("in", the default, or "out"), types (null follows CALLS and CONSTRUCTS), max_depth (null follows until nothing new is reached), limit (default 500), as_of, and known_at.
   * @return (ImpactResult): the start, each entity reached with its distance and the relation that first reached it, and whether limit cut the list; throws NotFoundError when the entity does not exist.
   */
  async impact(entityId: string, options: CodeImpactOptions = {}): Promise<ImpactResult> {
    return codeImpact(this.graph, entityId, options);
  }

  /**
   * Find the declarations some changed lines fall in, and follow calls from all of them as impact does.
   *
   * @param changes (string | Readonly<Record<string, ReadonlyArray<readonly number[]>>>): unified diff text, such as git diff prints, or each path's changed [start, end] line ranges.
   * @param options (CodeImpactOptions): the impact options: direction, types, max_depth, limit, as_of, known_at, and at_commit.
   * @return (ChangeImpactResult): the innermost declarations each range overlaps, or the file when none does, each entity reached from them, the ids of the declarations the diff deleted, a notice per unknown path or range in no declaration, and whether limit cut the list.
   */
  async changeImpact(
    changes: string | Readonly<Record<string, ReadonlyArray<readonly number[]>>>,
    options: CodeImpactOptions = {},
  ): Promise<ChangeImpactResult> {
    return codeChangeImpact(this.graph, changes, options);
  }

  /**
   * Index source code into the graph: files, declarations, module references, and call sites, with evidence.
   *
   * A module reference that names an indexed file links the two files with IMPORTS, or REEXPORTS for a re-export. A call whose target its scopes, imports, and receiver types determine also links the caller to that declaration with CALLS, or CONSTRUCTS for a type. A type links to each indexed type it names as a base with EXTENDS, or IMPLEMENTS for an interface it implements. A route registered with a literal path links its handler to an Endpoint with EXPOSES, and a client call to a literal URL links its caller to the one Endpoint it matches with REQUESTS.
   *
   * Each file is a source whose id is its path relative to its root (prefixed with the root's directory name when there are several roots). A file whose facts and text are unchanged since the last run costs no write. A changed file replaces its source, so what it no longer states is retired. The project is never run, built, or installed.
   *
   * @param roots (string | readonly string[]): up to eight local directories or remote git URLs.
   * @param options (CodeIndexOptions): ref selects a remote branch, tag or commit; the language ids to index (null for every language with an installed grammar), extra ignore patterns in .gitignore syntax applied at each root, bounds on files, bytes, entries, entities, and relations, and remove_missing to retire the files indexed before that this run did not index, except the ones skipped for their language or grammar (default true).
   * @return (CodeIndexResult): each file's status, the skipped files with reasons, the notices, and the warnings.
   */
  async index(roots: string | readonly string[], options: CodeIndexOptions = {}): Promise<CodeIndexResult> {
    return traced(
      "selfgraph.code.index",
      { "selfgraph.namespace": this.graph.namespace },
      () => {
        checkOptions("code.index", options, INDEX_KEYS);
        const paths = typeof roots === "string" ? [roots] : roots;
        if (!Array.isArray(paths)) {
          throw new ValidationError(`roots must be a path or a list of paths, got ${typeName(roots)}`);
        }
        return withRoots([...paths], options.ref, (local, remote) => this.indexRoots(local, options, remote));
      },
      codeIndexAttributes,
    );
  }

  /**
   * Walk, parse, resolve, and write the roots, as code.index does inside its span.
   *
   * @param roots (readonly string[]): the prepared directories to index.
   * @param options (CodeIndexOptions): the code.index options.
   * @param remote (Map<string, string>): checkout paths and their stable repository names.
   * @return (CodeIndexResult): each file's status, the skipped files, the notices, and the warnings.
   */
  private async indexRoots(
    roots: readonly string[],
    options: CodeIndexOptions,
    remote: Map<string, string>,
  ): Promise<CodeIndexResult> {
    const selected = strings("languages", options.languages);
    for (const language of selected ?? []) {
      if (!LANGUAGES.has(language)) {
        throw new ValidationError(
          `unknown language ${pyRepr(language)}${keyHint(language, [...LANGUAGES.keys()], "languages")}`,
        );
      }
    }
    const patterns = strings("ignore", options.ignore) ?? [];
    const bounds = limitsOf(options.limits);
    const removeMissing = options.remove_missing ?? true;
    requireBool("remove_missing", removeMissing);
    const [real, prefixes] = await checkRoots([...roots]);
    for (const [i, path] of real.entries()) {
      if (remote.has(path)) prefixes[i] = `${remote.get(path)}/`;
    }
    const found = await walk(real, prefixes, { languages: selected, patterns, limits: bounds, available });
    const skipped: CodeSkip[] = [...found.skipped];
    const notices: CodeNotice[] = [...found.notices];
    const models: FileModel[] = [];
    for (const source of found.files) {
      let model: FileModel;
      try {
        model = await parseFile(source);
      } catch {
        skipped.push({ path: source.source_id, reason: "unparsable", message: "the parser could not read it" });
        continue;
      }
      models.push(model);
      notices.push(...model.notices);
    }
    const project = { roots: real, names: prefixes, files: models, configs: await configsOf(real) };
    assignIds(project);
    const edges = new Map<string, ResolvedEdge[]>();
    for (const edge of resolve(project)) edges.set(edge.source_id, [...(edges.get(edge.source_id) ?? []), edge]);
    const facts = models.map((model) => [model, fileFacts(model, edges.get(model.source.source_id) ?? [])] as const);
    for (const kind of ["entities", "relations"] as const) {
      const bound = bounds[kind];
      if (facts.reduce((sum, [, f]) => sum + f[kind].length, 0) > bound) {
        throw new ValidationError(
          `code index exceeds ${bound} ${kind}; index a narrower folder or raise the ${kind} limit`,
        );
      }
    }
    const commits = real.map((root) => workTreeCommit(root));
    const [files, warnings] = await this.write(facts);
    if (removeMissing) {
      const kept = new Set([
        ...models.map((model) => model.source.source_id),
        ...skipped.filter((s) => KEPT_SKIPS.has(s.reason)).map((s) => s.path),
      ]);
      const [removed, notes] = await this.remove(kept);
      files.push(...removed);
      warnings.push(...notes);
    }
    await this.mark(models, commits, patterns);
    const missing = [
      ...new Set(
        skipped.filter((s) => s.reason === "grammar_missing").map((s) => languageFor(s.path.split("/").pop()!)!.name),
      ),
    ].sort(comparePy);
    if (missing.length && !models.length) {
      warnings.push({
        code: "grammar_missing",
        message:
          `no file was parsed because no grammar is installed for ${missing.join(", ")}; install them with ` +
          'pip install "selfgraph[code]" in Python, or npm install web-tree-sitter and the grammar packages of ' +
          "your languages in TypeScript",
        source_id: null,
        chunk_id: null,
        merge_id: null,
      });
    }
    return {
      roots: real.map((path) => remote.get(path) ?? path),
      files: files.sort((a, b) => comparePy(a.path, b.path)),
      skipped: skipped.sort((a, b) => comparePy(a.path, b.path)),
      notices: notices.sort((a, b) => comparePy(a.path, b.path) || (a.line ?? 0) - (b.line ?? 0)),
      ignored: found.ignored,
      warnings,
      totals: totalsOf(files, skipped),
    };
  }

  /**
   * Write each file whose facts or text changed, as a replacement of its source, and skip the rest.
   *
   * @param facts (readonly (readonly [FileModel, FileFacts])[]): each parsed file with the facts it states.
   * @return ([CodeFile[], InsertWarning[]]): each file's status, and the warnings of the writes.
   */
  private async write(facts: readonly (readonly [FileModel, FileFacts])[]): Promise<[CodeFile[], InsertWarning[]]> {
    const ids = facts.map(([model]) => model.id);
    const stored = await this.graph.read((store, ns) => ops.nodesById(store, ns, L_ENTITY, ids));
    const rows = await this.graph.read((store, ns) =>
      ops.nodesWhere(
        store,
        ns,
        L_SOURCE_VERSION,
        "source_id",
        facts.map(([model]) => model.source.source_id),
      ),
    );
    const versions = new Map<string, string[]>();
    rows.sort((a, b) => comparePy(String(a.created_at), String(b.created_at)) || comparePy(String(a.id), String(b.id)));
    for (const row of rows) {
      if (row.replaced_by != null) continue;
      const path = String(row.source_id);
      versions.set(path, [...(versions.get(path) ?? []), String(row.id)]);
    }
    const files: CodeFile[] = [];
    const warnings: InsertWarning[] = [];
    for (const [model, fact] of facts) {
      const source = model.source;
      const path = source.source_id;
      const version = sourceVersionId(path, contentHash(utf8(source.text)));
      const current = versions.get(path) ?? [];
      const counts = { entities: fact.entities.length, relations: fact.relations.length };
      const props = stored.get(model.id);
      const digest = fact.entities[0]!.properties.digest;
      if (
        current.length === 1 &&
        current[0] === version &&
        props !== undefined &&
        decodeEntity(props).properties.digest === digest
      ) {
        files.push({
          path,
          status: "unchanged",
          language: source.language,
          source_version: version,
          ...counts,
          source_diff: null,
        });
        continue;
      }
      const result = await this.insert.apply(
        parseOrThrow(Extraction, fact, "facts"),
        {
          source_id: path,
          parsed_text: source.text,
          media_type: "text/plain",
          metadata: { language: source.language },
          default_event_time: null,
          warnings: [],
          replace_source: true,
          restated: true,
        },
        null,
        null,
        null,
        null,
        false,
        null,
        true,
      );
      files.push({
        path,
        status: current.length ? "updated" : "added",
        language: source.language,
        source_version: result.source_version,
        ...counts,
        source_diff: result.source_diff,
      });
      const notes = result.warnings.filter((w) => w.code !== "placeholder_created");
      warnings.push(...retiredNotes(path, notes, result.source_diff?.retired.length ?? 0, "no longer states them"));
    }
    return [files, warnings];
  }

  /**
   * Record each HEAD commit of the roots, unless a file indexed or indexable under it differs, as a new version.
   *
   * @param models (readonly FileModel[]): the files this run indexed.
   * @param commits (readonly ([string, Set<string>, string[]] | null)[]): per root, its HEAD commit, the paths that match it, and the paths deleted from it, or null outside git.
   * @param patterns (string[]): the run's extra ignore patterns.
   * @return (Promise<void>): nothing; at_commit reads the newest version of a commit's source as the commit's known_at.
   */
  private async mark(
    models: readonly FileModel[],
    commits: readonly ([string, Set<string>, string[]] | null)[],
    patterns: string[],
  ): Promise<void> {
    const dirty = new Set(
      models.flatMap((m) => {
        const stamp = commits[m.source.root];
        return stamp && !stamp[1].has(m.source.path) ? [stamp[0]] : [];
      }),
    );
    const rules = parseRules(patterns.join("\n"), "");
    for (const stamp of commits) {
      for (const path of stamp?.[2] ?? []) {
        const parts = path.split("/");
        const kept = !parts.some((_, i) => ignored(rules, parts.slice(0, i + 1).join("/"), i < parts.length - 1));
        if (stamp && kept && languageFor(parts.at(-1)!) !== null) dirty.add(stamp[0]);
      }
    }
    const shas = new Set(commits.flatMap((stamp) => (stamp && !dirty.has(stamp[0]) ? [stamp[0]] : [])));
    for (const sha of [...shas].sort(comparePy)) {
      await this.insert.apply(
        parseOrThrow(Extraction, {}, "facts"),
        {
          source_id: COMMIT_SOURCE + sha,
          parsed_text: now().toISOString(),
          media_type: "text/plain",
          metadata: { commit: sha },
          default_event_time: null,
          warnings: [],
          replace_source: true,
        },
        null,
        null,
        null,
        null,
      );
    }
  }

  /**
   * Retire the sources of indexed files that this run did not index or keep.
   *
   * @param kept (Set<string>): the source ids this run indexed or skipped for their language or grammar.
   * @return ([CodeFile[], InsertWarning[]]): a removed status per retired file, and the warnings.
   */
  private async remove(kept: Set<string>): Promise<[CodeFile[], InsertWarning[]]> {
    const listed = await this.graph.read((store, ns) =>
      ops.scan((skip, limit) => ops.listEntities(store, ns, { type: "File", skip, limit, placeholder: false })),
    );
    const files: CodeFile[] = [];
    const warnings: InsertWarning[] = [];
    for (const entity of listed) {
      const path = entity.properties.path;
      if (typeof path !== "string" || kept.has(path) || !Object.hasOwn(entity.properties, "digest")) continue;
      const at = now();
      const removed = await this.graph.write((tx, ns) => ops.removeSource(tx, ns, path, at, at, this.graph.caps()));
      if (removed === null) continue;
      const [retired, notes] = removed;
      files.push({
        path,
        status: "removed",
        language: null,
        source_version: null,
        entities: 0,
        relations: 0,
        source_diff: { kept: [], added: [], retired },
      });
      const sourced = notes.map((w) => ({ ...w, source_id: path }));
      warnings.push(...retiredNotes(path, sourced, retired.length, "was removed"));
    }
    return [files, warnings];
  }
}
