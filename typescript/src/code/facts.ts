import { canonicalEntityId, contentHash } from "../ids.js";
import { comparePy, cpLen, pyJsonDumps, utf8 } from "../internal/py.js";
import { DATA, tables } from "./languages.js";
import type { FileModel, ProjectModel, ResolvedEdge, Span } from "./model.js";

export const MAX_ID_BYTES = 1000;

interface EvidenceFact {
  source_id: string;
  quote: string;
  start_offset: number;
  end_offset: number;
}

interface EntityFact {
  id: string;
  type: string;
  name: string;
  aliases?: string[];
  properties: Record<string, string | number | boolean>;
}

interface RelationFact {
  from_entity: string;
  type: string;
  to_entity: string;
  properties: { line?: number; lines?: number[]; resolution?: string };
  evidence: EvidenceFact[];
}

export interface FileFacts {
  entities: EntityFact[];
  relations: RelationFact[];
}

/**
 * Shorten an id that would pass the store's id size limit, keeping it unique with a digest of the full id.
 *
 * @param eid (string): the id.
 * @return (string): the id, or its leading part followed by "~" and a digest of the whole.
 */
function fit(eid: string): string {
  const data = utf8(eid);
  if (data.length <= MAX_ID_BYTES) return eid;
  let head = "";
  let size = 0;
  for (const ch of eid) {
    size += utf8(ch).length;
    if (size > MAX_ID_BYTES - 26) break;
    head += ch;
  }
  return `${head}~${contentHash(data)}`;
}

/**
 * Give each raw id its canonical form, numbering later ones that collide with an earlier one: "#2", "#3".
 *
 * @param raw (string[]): the ids, in the order that decides which one keeps the plain form.
 * @return (string[]): the unique ids, in the same order.
 */
function unique(raw: string[]): string[] {
  const seen = new Map<string, number>();
  return raw.map((eid) => {
    const key = canonicalEntityId(fit(eid));
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    return count === 1 ? key : canonicalEntityId(fit(`${eid}#${count}`));
  });
}

/**
 * The language a module name belongs to: JavaScript for JS and TS, else the file's own.
 *
 * @param language (string): the file's language id.
 * @return (string): the module language.
 */
function moduleScope(language: string): string {
  return tables(language).modules ?? language;
}

/**
 * Give every file, declaration, module reference, call site, and endpoint of a project its "<type>:<path>[:<name>]"
 * or "endpoint:<METHOD> <path>" id.
 *
 * @param project (ProjectModel): the parsed project; ids are set in place, and a later name that collides by case or spacing, in document or path order, gets a "#2" suffix.
 */
export function assignIds(project: ProjectModel): void {
  const files = [...project.files].sort((a, b) => comparePy(a.source.source_id, b.source.source_id));
  const fileIds = unique(files.map((f) => `file:${f.source.source_id}`));
  files.forEach((model, i) => {
    model.id = fileIds[i]!;
  });
  const pairs = new Map<string, [string, string]>();
  for (const f of project.files) {
    const scope = moduleScope(f.source.language);
    for (const ref of f.modules) pairs.set(`${scope}\u0000${ref.module}`, [scope, ref.module]);
  }
  const modules = [...pairs.entries()].sort(([, a], [, b]) => comparePy(a[0], b[0]) || comparePy(a[1], b[1]));
  const moduleIds = unique(modules.map(([, [scope, name]]) => `module:${scope}:${name}`));
  const moduleId = new Map(modules.map(([key], i) => [key, moduleIds[i]!]));
  const routes = new Map<string, [string, string]>();
  for (const f of project.files) for (const r of f.routes) routes.set(`${r.method}\u0000${r.path}`, [r.method, r.path]);
  const endpoints = [...routes.entries()].sort(([, a], [, b]) => comparePy(a[0], b[0]) || comparePy(a[1], b[1]));
  const endpointIds = unique(endpoints.map(([, [method, path]]) => `endpoint:${method} ${path}`));
  const endpointId = new Map(endpoints.map(([key], i) => [key, endpointIds[i]!]));
  for (const model of project.files) {
    const path = model.source.source_id;
    const declIds = unique(
      model.declarations.map((d) => `${DATA.types[d.kind]!.toLowerCase()}:${path}:${d.qualified}`),
    );
    model.declarations.forEach((decl, i) => {
      decl.id = declIds[i]!;
    });
    const scope = moduleScope(model.source.language);
    for (const ref of model.modules) ref.id = moduleId.get(`${scope}\u0000${ref.module}`)!;
    const callees = [...new Set(model.calls.map((call) => call.callee))];
    const ids = unique(callees.map((callee) => `callsite:${path}:${callee}`));
    const callIds = new Map(callees.map((callee, i) => [callee, ids[i]!]));
    for (const call of model.calls) call.id = callIds.get(call.callee)!;
    for (const route of model.routes) route.id = endpointId.get(`${route.method}\u0000${route.path}`)!;
  }
}

/**
 * Evidence that quotes a span of a file, with code point offsets that slice the quote out of its text.
 *
 * @param path (string): the file's source id.
 * @param span (Span): the span.
 * @param quote (string): the bounded excerpt that starts the span.
 * @return (EvidenceFact): the evidence input.
 */
function evidence(path: string, span: Span, quote: string): EvidenceFact {
  return { source_id: path, quote, start_offset: span.start, end_offset: span.start + cpLen(quote) };
}

/**
 * Build the facts one file states, with its File entity carrying a digest of them and of the file text.
 *
 * @param model (FileModel): the parsed file, with ids assigned.
 * @param edges (ResolvedEdge[]): the resolved edges attributed to this file.
 * @return (FileFacts): the facts, as insert.facts takes them.
 */
export function fileFacts(model: FileModel, edges: ResolvedEdge[]): FileFacts {
  const source = model.source;
  const path = source.source_id;
  const language = source.language;
  const fileEntity: EntityFact = {
    id: model.id,
    type: "File",
    name: path,
    properties: { path, language, lines: model.lines },
  };
  const entities: EntityFact[] = [fileEntity];
  const relations = new Map<string, RelationFact>();
  const relate = (fromId: string, type: string, toId: string, span: Span, quote: string, many: boolean, how = "") => {
    const ev = evidence(path, span, quote);
    const key = `${fromId}\u0000${type}\u0000${toId}`;
    const rel = relations.get(key);
    if (rel === undefined) {
      relations.set(key, {
        from_entity: fromId,
        type,
        to_entity: toId,
        properties: { ...(many ? { lines: [span.line] } : { line: span.line }), ...(how ? { resolution: how } : {}) },
        evidence: [ev],
      });
    } else if (!rel.evidence.some((e) => e.start_offset === ev.start_offset && e.quote === ev.quote)) {
      rel.evidence.push(ev);
      if (many && !rel.properties.lines!.includes(span.line)) rel.properties.lines!.push(span.line);
    }
  };
  for (const decl of model.declarations) {
    const entity: EntityFact = {
      id: decl.id,
      type: DATA.types[decl.kind]!,
      name: decl.qualified,
      properties: {
        path,
        language,
        line: decl.span.line,
        column: decl.span.column,
        end_line: decl.span.end_line,
        end_column: decl.span.end_column,
        signature: decl.signature,
      },
    };
    if (decl.name !== decl.qualified) entity.aliases = [decl.name];
    entities.push(entity);
    const owner = decl.parent === null ? model.id : model.declarations[decl.parent]!.id;
    relate(owner, "CONTAINS", decl.id, decl.span, decl.excerpt, false);
  }
  const scope = moduleScope(language);
  const seen = new Set<string>();
  for (const ref of model.modules) {
    if (!seen.has(ref.id)) {
      seen.add(ref.id);
      entities.push({
        id: ref.id,
        type: "Module",
        name: ref.module,
        properties: { language: scope, relative: ref.relative },
      });
    }
    relate(model.id, "USES_MODULE", ref.id, ref.span, ref.excerpt, true);
  }
  for (const call of model.calls) {
    if (!seen.has(call.id)) {
      seen.add(call.id);
      entities.push({ id: call.id, type: "CallSite", name: call.callee, properties: { path, language } });
    }
    const caller = call.caller === null ? model.id : model.declarations[call.caller]!.id;
    relate(caller, "CALL_SITE", call.id, call.span, call.excerpt, true);
  }
  for (const route of model.routes) {
    if (!seen.has(route.id)) {
      seen.add(route.id);
      entities.push({
        id: route.id,
        type: "Endpoint",
        name: `${route.method} ${route.path}`,
        properties: { method: route.method, path: route.path },
      });
    }
  }
  for (const binding of model.bindings) {
    if (binding.kind === "mapping" && binding.owner !== null) {
      const decl = model.declarations[binding.owner]!;
      entities.push({
        id: `table:${decl.id.slice(decl.id.indexOf(":") + 1)}`,
        type: "Table",
        name: binding.name,
        properties: { path, language },
      });
    }
  }
  for (const edge of edges) relate(edge.from_id, edge.type, edge.to_id, edge.span, edge.excerpt, true, edge.resolution);
  const facts: FileFacts = { entities, relations: [...relations.values()] };
  const digest = { text: contentHash(utf8(source.text)), facts };
  fileEntity.properties.digest = contentHash(utf8(pyJsonDumps(digest, { sortKeys: true })));
  return facts;
}
