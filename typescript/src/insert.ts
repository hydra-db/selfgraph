import type { GraphAccess } from "./access.js";
import { type Chunking, requireChunking } from "./chunking.js";
import { judgeContradictions } from "./contradiction.js";
import { ExtractionError, errorMessage, SelfGraphError, ValidationError } from "./errors.js";
import { NERExtractor } from "./extraction/basic.js";
import { LLMExtractor } from "./extraction/extractor.js";
import * as ids from "./ids.js";
import { comparePy, isPlainObject, pyRepr, pyStrip, utf8 } from "./internal/py.js";
import { insertAttributes, syncAttributes, traced } from "./internal/tracing.js";
import { L_TRACE } from "./labels.js";
import { type ExtractionTasks, taskCap } from "./llm/tasks.js";
import {
  asInput,
  type DateTimeInput,
  DEFAULT_STATUS,
  type DecisionTrace,
  type Evidence,
  Extraction,
  ExtractionInstructions,
  ExtractionPrompts,
  type FactsInput,
  type InsertResult,
  type InsertWarning,
  insertWarning,
  type JsonObject,
  type ParsedDecisionTraceInput,
  type ParsedDocument,
  type ParsedExtraction,
  parseOrThrow,
  type SourceDiff,
  type Status,
  type SyncedSource,
  type SyncResult,
} from "./models.js";
import * as ops from "./ops.js";
import type { Extractor, LLMClient } from "./protocols.js";
import { recordSource } from "./provenance.js";
import {
  type EntityResolver,
  mergeWarnings,
  planResolution,
  type ResolverMode,
  resolverFor,
  saveMerges,
  statementsOf,
  trimResolution,
} from "./resolution.js";
import {
  asSchema,
  type ContradictionMode,
  canonicalizeTypes,
  dropOffSchema,
  enforceSchema,
  type ParsedSchema,
  requireSchemaForMode,
  requireSchemaMode,
  type Schema,
  type SchemaMode,
} from "./schema.js";
import {
  checkOptions,
  isUnstorable,
  keysOf,
  parseTime,
  requireBool,
  requireJsonMapping,
  requireOptionalText,
  requireStr,
  typeName,
} from "./validate.js";

export interface InsertTextOptions {
  /** Stable id of the source text belongs to. */
  source_id?: string | null;
  /** Default event time for the extracted facts. */
  event_time?: DateTimeInput | null;
  /** Extra properties to store on the source. */
  metadata?: JsonObject | null;
  /** Domain guidance for this extraction. Defaults to the graph guidance. */
  instructions?: ExtractionInstructions | null;
  /** Template overrides for this extraction. Defaults to the graph templates. */
  prompts?: ExtractionPrompts | null;
  /** Schema for this insert. Defaults to the graph schema. */
  schema?: Schema | ParsedSchema | null;
  /** How to handle facts outside the schema. Defaults to the graph mode. */
  schema_mode?: SchemaMode | null;
  /** Entity matching policy for this insert. Defaults to the graph policy. */
  resolver?: EntityResolver | ResolverMode | null;
  /** Conflict handling policy for this insert. Defaults to the graph policy. */
  contradiction?: ContradictionMode | null;
  /** Retire facts that were stated only by earlier versions of this source. */
  replace_source?: boolean;
  /** Split by token count or by heading. */
  chunking?: Chunking;
  /** Entities, relations, preferences, and decisions to store with the text instead of extracting them; evidence without a source_id cites source_id. */
  facts?: FactsInput | null;
}

export interface InsertFactsOptions {
  source_id?: string | null;
  event_time?: DateTimeInput | null;
  schema?: Schema | ParsedSchema | null;
  schema_mode?: SchemaMode | null;
  resolver?: EntityResolver | ResolverMode | null;
  contradiction?: ContradictionMode | null;
  placeholders?: boolean;
}

const FACTS_KEYS = keysOf<InsertFactsOptions>({
  source_id: true,
  event_time: true,
  schema: true,
  schema_mode: true,
  resolver: true,
  contradiction: true,
  placeholders: true,
});
const TEXT_KEYS = keysOf<InsertTextOptions>({
  source_id: true,
  event_time: true,
  metadata: true,
  instructions: true,
  prompts: true,
  schema: true,
  schema_mode: true,
  resolver: true,
  contradiction: true,
  replace_source: true,
  chunking: true,
  facts: true,
});

export interface SyncOptions {
  remove_missing?: boolean;
  instructions?: ExtractionInstructions | null;
  prompts?: ExtractionPrompts | null;
  schema?: Schema | ParsedSchema | null;
  schema_mode?: SchemaMode | null;
  resolver?: EntityResolver | ResolverMode | null;
  contradiction?: ContradictionMode | null;
  chunking?: Chunking;
}

const SYNC_KEYS = keysOf<SyncOptions>({
  remove_missing: true,
  instructions: true,
  prompts: true,
  schema: true,
  schema_mode: true,
  resolver: true,
  contradiction: true,
  chunking: true,
});

/**
 * Merge an inserted decision over the stored one, so a restatement keeps every field it leaves out.
 *
 * @param dec (ParsedDecisionTraceInput): the decision as inserted.
 * @param stored (DecisionTrace | null): the stored trace with the same id, or null when it is new.
 * @param defaultEventTime (Date | null): the insert's event_time, for a decision that names none.
 * @return (ParsedDecisionTraceInput & { status: Status }): the decision to write; a new one without a status is completed.
 */
function restated(
  dec: ParsedDecisionTraceInput,
  stored: DecisionTrace | null,
  defaultEventTime: Date | null,
): ParsedDecisionTraceInput & { status: Status } {
  const eventTime = dec.event_time ?? defaultEventTime;
  if (stored === null) return { ...dec, status: dec.status ?? DEFAULT_STATUS, event_time: eventTime };
  const list = (given: string[], kept: string[]) => (given.length > 0 ? given : kept);
  return {
    ...dec,
    steps: list(
      dec.steps,
      stored.steps.map((s) => s.relation_id),
    ),
    actor_entity: dec.actor_entity ?? stored.actor_entity,
    summary: dec.summary ?? stored.summary,
    rationale: dec.rationale ?? stored.rationale,
    outcome_entity: dec.outcome_entity ?? stored.outcome_entity,
    alternative_entities: list(dec.alternative_entities, stored.alternative_entities),
    status: dec.status ?? stored.status,
    event_time: eventTime ?? stored.event_time,
  };
}

export interface ExtractionSetup {
  llm: LLMClient | null;
  passes?: ExtractionTasks;
  resolver_llm: LLMClient | null;
  instructions: ExtractionInstructions | null;
  prompts: ExtractionPrompts | null;
  extractor: Extractor | null;
  resolver: EntityResolver | null;
  resolver_tier: string;
  extraction: string | null;
}

export interface Provenance {
  source_id: string | null;
  parsed_text: string;
  media_type: string;
  metadata: JsonObject | null;
  default_event_time: Date | null;
  warnings: InsertWarning[];
  replace_source: boolean;
  restated?: boolean;
  chunking?: Chunking;
}

export class Insert {
  readonly upsert_text = this.text.bind(this);
  readonly upsert_facts = this.facts.bind(this);
  constructor(
    private readonly graph: GraphAccess,
    private readonly setup: ExtractionSetup,
  ) {}

  private resolverFor(resolver: EntityResolver | ResolverMode): [string, EntityResolver | null] {
    const { llm_tasks, max_tier } = this.graph.tiers;
    return resolverFor(resolver, this.setup.resolver_llm, taskCap(llm_tasks.resolution, max_tier));
  }

  /**
   * Choose the extractor for one insert: custom, then LLM when the extraction tier is llm, then the LLM-free fallback.
   *
   * @param callInstructions (ExtractionInstructions | null): per-call extraction instructions.
   * @param callPrompts (ExtractionPrompts | null): per-call prompt overrides.
   * @param schema (ParsedSchema | null): the per-call schema, or null for the graph's.
   * @param sourceId (string | null): the source id the warnings belong to.
   * @param chunking (Chunking): how the LLM extractor splits the text, the same way the source is stored.
   * @return (Extractor): the extractor.
   */
  private extractorFor(
    callInstructions: ExtractionInstructions | null,
    callPrompts: ExtractionPrompts | null,
    schema: ParsedSchema | null,
    sourceId: string | null,
    chunking: Chunking,
  ): Extractor {
    const { extractor, llm, passes, prompts, instructions, extraction } = this.setup;
    if (extractor !== null) return extractor;
    if (extraction !== "llm") return new NERExtractor();
    return new LLMExtractor(llm, {
      llm_tasks: passes,
      prompts,
      instructions,
      call_prompts: callPrompts,
      call_instructions: callInstructions,
      schema: schema ?? this.graph.schema,
      source_id: sourceId,
      chunking,
    });
  }

  /**
   * Validate and write facts, with optional source provenance, in one store transaction.
   *
   * @param facts (ParsedExtraction): the parsed facts.
   * @param source (Provenance): the source and provenance fields, the warnings to report, and restated, set by an internal writer that restates the whole source so replace_source retires what it no longer yields.
   * @param schema (ParsedSchema | null): the per-call schema, or null for the graph's.
   * @param schemaMode (SchemaMode | null): the per-call schema mode, or null for the graph's.
   * @param resolver (EntityResolver | ResolverMode | null): the per-call entity resolver, or null for the graph's.
   * @param contradiction (ContradictionMode | null): the per-call contradiction mode, or null for the graph's.
   * @param extracted (boolean): the facts came from extraction, so strict mode drops what is off schema instead of throwing.
   * @param extraction (string | null): the extraction tier that ran, named in the result's tiers, or null when nothing was extracted.
   * @param placeholders (boolean): store a placeholder for each entity reference the graph does not hold yet.
   * @return (InsertResult): the insert result.
   */
  async apply(
    facts: ParsedExtraction,
    source: Provenance,
    schema: ParsedSchema | null,
    schemaMode: SchemaMode | null,
    resolver: EntityResolver | ResolverMode | null,
    contradiction: ContradictionMode | null,
    extracted = false,
    extraction: string | null = null,
    placeholders = false,
  ): Promise<InsertResult> {
    const createdAt = new Date();
    const activeSchema = schema ?? this.graph.schema;
    const mode = schemaMode ?? this.graph.schemaMode;
    requireSchemaMode(mode);
    requireSchemaForMode(mode, activeSchema);
    const { llm } = this.graph.tiers;
    const [resolverTier, activeResolver] =
      resolver === null ? [this.setup.resolver_tier, this.setup.resolver] : this.resolverFor(resolver);
    const { contradiction: conflicts, caps, judged } = this.graph.contradictionFor(contradiction, activeSchema);
    const used: Record<string, string> = {
      ...(extraction !== null && { extraction }),
      resolution: resolverTier,
      contradiction: judged ? "llm" : conflicts,
    };
    return this.graph.write(async (tx, ns) => {
      const missing: string[] | undefined = placeholders ? [] : undefined;
      const canonical = await ops.validateFacts(tx, ns, facts, (o) => canonicalizeTypes(o, activeSchema), missing);
      const stamped = {
        ...canonical,
        relations: canonical.relations.map((r) => ({ ...r, event_time: r.event_time ?? source.default_event_time })),
      };
      let resolution =
        activeResolver === null ? null : await planResolution(tx, ns, stamped, activeResolver, activeSchema, createdAt);
      let resolved = resolution?.facts ?? canonical;
      let dropped: InsertWarning[] = [];
      if (extracted && mode === "strict") {
        [resolved, dropped] = await dropOffSchema(tx, ns, resolved, activeSchema);
        if (resolution !== null && dropped.length) resolution = trimResolution(resolution, resolved);
      }
      const maxCount = mode === "strict" && conflicts !== "off";
      const checked = await enforceSchema(tx, ns, resolved, activeSchema, mode, true, maxCount, null, true);
      const found: InsertWarning[] = [];
      if (mode === "strict" && conflicts === "warn")
        await ops.requireMaxCount(tx, ns, caps, resolved.relations, source.default_event_time, createdAt);
      await ops.requireRelationIdentities(tx, ns, resolved.relations);
      await ops.requirePreferenceIdentities(tx, ns, resolved.preferences);
      let judgment: ((at: Date) => Promise<InsertWarning[]>) | null = null;
      if (judged && llm !== null) {
        const planned = await ops.upsertRelations(
          tx,
          ns,
          resolved.relations.map((rel) => [rel, []] as const),
          source.default_event_time,
          createdAt,
          { contradiction: conflicts, caps, dry_run: true },
        );
        judgment = await judgeContradictions(
          tx,
          ns,
          llm,
          planned,
          caps,
          createdAt,
          new Map(resolved.entities.map((ent) => [ent.id || ids.entityId(ent.type, ent.name), ent.name])),
        );
      }
      let sourceVersion: string | null = null;
      let baseEvidence: Evidence[] = [];
      const prior =
        source.replace_source && source.source_id !== null
          ? await ops.sourceTargets(tx, ns, source.source_id)
          : new Set<string>();

      if (source.source_id !== null) {
        [sourceVersion, baseEvidence] = await recordSource(tx, ns, {
          ...source,
          source_id: source.source_id,
          created_at: createdAt,
          event_time: source.default_event_time,
        });
      }

      await ops.preserveEntityWrites(
        tx,
        ns,
        canonical.entities.map(
          (ent) =>
            [
              ent.id || ids.entityId(ent.type, ent.name),
              { aliases: [...ent.aliases, ent.name], properties: ent.properties, external_ids: ent.external_ids },
            ] as const,
        ),
      );
      const entities = await ops.upsertEntities(
        tx,
        ns,
        resolved.entities,
        [...baseEvidence],
        createdAt,
        new Set(activeSchema?.entities.map((t) => t.name) ?? []),
        resolution?.entity_via ?? null,
      );
      if (missing?.length) {
        found.push(...(await ops.upsertPlaceholders(tx, ns, missing, createdAt)).map(ops.placeholderWarning));
      }
      const items = resolved.relations.map(
        (rel) => [rel, ops.relationEvidence(rel.evidence, baseEvidence, source.source_id, sourceVersion)] as const,
      );
      const via = resolution && items.map(([rel, ev]) => ev.map(() => statementsOf(resolution, rel)));
      const relations = await ops.upsertRelations(tx, ns, items, source.default_event_time, createdAt, {
        contradiction: conflicts,
        caps,
        warnings: found,
        ...(via ? { via } : {}),
      });
      if (judgment !== null) found.push(...(await judgment(createdAt)));

      let diff: SourceDiff | null = null;
      if (source.replace_source && source.source_id !== null && sourceVersion !== null) {
        const produced = new Set(relations.map((r) => r.id));
        const at = source.default_event_time ?? createdAt;
        const incomplete = source.warnings.some((w) => w.code === "extraction_partial_failure" && w.chunk_id !== null);
        const [retired, notes] = incomplete
          ? [[], []]
          : await ops.replaceSource(
              tx,
              ns,
              source.source_id,
              sourceVersion,
              [...prior].filter((id) => !produced.has(id)),
              at,
              createdAt,
              source.restated,
            );
        found.push(...notes);
        const sorted = (keep: (id: string) => boolean) => [...produced].filter(keep).sort(comparePy);
        diff = { kept: sorted((id) => prior.has(id)), added: sorted((id) => !prior.has(id)), retired };
      }

      const preferences = await ops.upsertPreferences(
        tx,
        ns,
        resolved.preferences,
        source.default_event_time,
        createdAt,
      );

      const decisions = [];
      for (const given of resolved.decisions) {
        const tid = given.id || ids.decisionId(given.actor_entity, given.title);
        await tx.lockNode(ns, L_TRACE, tid);
        const dec = restated(given, await ops.getTrace(tx, ns, tid), source.default_event_time);
        decisions.push(
          await ops.upsertTrace(tx, ns, {
            tid,
            title: dec.title,
            step_rel_ids: [...dec.steps],
            actor_entity: dec.actor_entity,
            summary: dec.summary,
            rationale: dec.rationale,
            outcome_entity: dec.outcome_entity,
            alternative_entities: [...dec.alternative_entities],
            status: dec.status,
            event_time: dec.event_time,
            created_at: createdAt,
          }),
        );
      }

      const merges =
        resolution === null
          ? []
          : await saveMerges(tx, ns, resolution, source.source_id, sourceVersion, baseEvidence, createdAt);
      return {
        source_id: source.source_id,
        source_version: sourceVersion,
        created_at: createdAt,
        entities: ops.uniqueById(entities),
        relations: ops.uniqueById(relations),
        preferences: ops.uniqueById(preferences),
        decisions: ops.uniqueById(decisions),
        warnings: [
          ...source.warnings,
          ...dropped,
          ...checked,
          ...mergeWarnings(merges),
          ...(resolution?.warnings ?? []),
          ...found,
        ].map((w) => (w.source_id == null ? { ...w, source_id: source.source_id } : w)),
        merges,
        tiers: used,
        source_diff: diff,
      };
    });
  }

  private async extract(extractor: Extractor, document: ParsedDocument): Promise<ParsedExtraction> {
    let raw: Extraction;
    try {
      raw = await extractor.extract(document);
    } catch (exc) {
      if (exc instanceof SelfGraphError) throw exc;
      throw new ExtractionError(`extraction failed: ${errorMessage(exc)}`, { cause: exc });
    }
    return parseOrThrow(Extraction, raw, "facts from extractor");
  }

  /**
   * Extract and upsert text facts; content.upsert_text is the noun path and insert.text its compatibility alias.
   *
   * With replace_source, the text is the new content of source_id: every current relation that only older versions of
   * the source stated, and that this text no longer yields, is retired (invalidated_at set, nothing deleted, still
   * visible to as_of), and the result's source_diff lists what was kept, added, and retired.
   *
   * @param text - Text to extract facts from.
   * @param options - Source metadata, extraction and schema overrides, and replacement behavior.
   * @returns The inserted facts and, for replacements, a source diff.
   */
  async text(text: string, options: InsertTextOptions = {}): Promise<InsertResult> {
    return traced(
      "selfgraph.insert.text",
      { "selfgraph.namespace": this.graph.namespace },
      () => this.extractText(text, options),
      insertAttributes,
      this.graph.telemetry,
    );
  }

  /**
   * Validate text, extract its facts, and apply them, as insert.text does inside its span.
   *
   * @param text (string): the text to extract from.
   * @param options (InsertTextOptions): the insert.text options.
   * @return (InsertResult): what was inserted.
   */
  private async extractText(text: string, options: InsertTextOptions): Promise<InsertResult> {
    if (typeof text !== "string") throw new ValidationError(`text must be a string, got ${typeName(text)}`);
    checkOptions("insert.text", options, TEXT_KEYS);
    if (isUnstorable(text)) {
      throw new ValidationError("text cannot contain NUL or unpaired surrogate characters");
    }
    requireOptionalText("source_id", options.source_id);
    const replaceSource = options.replace_source ?? false;
    requireBool("replace_source", replaceSource);
    const chunking = options.chunking ?? "tokens";
    requireChunking(chunking);
    if (replaceSource && options.source_id == null) {
      throw new ValidationError("replace_source needs a source_id: it replaces that source's earlier versions");
    }
    requireJsonMapping("metadata", options.metadata);
    if (options.resolver != null) this.resolverFor(options.resolver);
    const eventTime = parseTime(options.event_time, "event_time");
    if (!pyStrip(text)) throw new ValidationError("text cannot be empty or whitespace");
    const activeSchema = asSchema(options.schema);
    requireSchemaForMode(options.schema_mode ?? this.graph.schemaMode, activeSchema ?? this.graph.schema);
    const callInstructions = asInput(ExtractionInstructions, options.instructions, "instructions");
    const callPrompts = asInput(ExtractionPrompts, options.prompts, "prompts");
    if (options.facts != null) {
      if (callInstructions != null || callPrompts != null) {
        throw new ValidationError(
          "instructions and prompts guide extraction, which facts skip; pass one or the other",
          {
            field: "facts",
          },
        );
      }
      return this.apply(
        parseOrThrow(Extraction, inheritSource(options.facts, options.source_id ?? null), "facts"),
        {
          source_id: options.source_id ?? null,
          parsed_text: text,
          media_type: "text/plain",
          metadata: options.metadata ?? null,
          default_event_time: eventTime,
          warnings: [],
          replace_source: replaceSource,
          chunking,
        },
        activeSchema,
        options.schema_mode ?? null,
        options.resolver ?? null,
        options.contradiction ?? null,
        false,
        null,
      );
    }
    const extractor = this.extractorFor(
      callInstructions,
      callPrompts,
      activeSchema,
      options.source_id ?? null,
      chunking,
    );
    const document: ParsedDocument = { text, media_type: "text/plain", metadata: { ...(options.metadata ?? {}) } };
    const facts = await this.extract(extractor, document);
    const warnings: InsertWarning[] = extractor.popWarnings?.() ?? [];
    const { instructions, prompts } = this.setup;
    const customized = callInstructions || callPrompts || instructions || prompts;
    if (customized && !(extractor instanceof LLMExtractor)) {
      warnings.push(
        insertWarning(
          "prompts_ignored",
          "instructions and prompts apply only to LLM extraction, and no LLM is configured",
        ),
      );
    }
    return this.apply(
      facts,
      {
        source_id: options.source_id ?? null,
        parsed_text: text,
        media_type: document.media_type,
        metadata: options.metadata ?? null,
        default_event_time: eventTime,
        warnings,
        replace_source: replaceSource,
        chunking,
      },
      activeSchema,
      options.schema_mode ?? null,
      options.resolver ?? null,
      options.contradiction ?? null,
      true,
      this.setup.extractor !== null
        ? "custom"
        : extractor instanceof LLMExtractor
          ? "llm"
          : (extractor.tier ?? "custom"),
    );
  }

  /**
   * Sync a set of text sources into the graph, extracting only the sources whose text changed.
   *
   * A source whose only current version already has this exact text is unchanged and costs no extraction and no
   * write. Any other source goes through insert.text with replace_source. With remove_missing, every other source in
   * the namespace is retired as replace_source would retire it (invalidated_at set, nothing deleted).
   *
   * @param sources (Record<string, string | null>): each source id with its full text; null leaves that source as it is.
   * @param options (SyncOptions): remove_missing, and the extraction, schema, resolver, contradiction, and chunking options of insert.text.
   * @return (SyncResult): each source's status with its insert result or source diff, and every warning.
   */
  async sync(sources: Record<string, string | null>, options: SyncOptions = {}): Promise<SyncResult> {
    return traced(
      "selfgraph.insert.sync",
      { "selfgraph.namespace": this.graph.namespace },
      () => this.syncSources(sources, options),
      syncAttributes,
      this.graph.telemetry,
    );
  }

  /**
   * Sync the sources, as insert.sync does inside its span.
   *
   * @param sources (Record<string, string | null>): each source id with its full text, or null to leave it.
   * @param options (SyncOptions): the insert.sync options.
   * @return (SyncResult): each source's status and every warning.
   */
  private async syncSources(sources: Record<string, string | null>, options: SyncOptions): Promise<SyncResult> {
    checkOptions("insert.sync", options, SYNC_KEYS);
    if (!isPlainObject(sources)) {
      throw new ValidationError(`sources must be a mapping of source id to text, got ${typeName(sources)}`);
    }
    const { remove_missing: removeMissing = false, ...textOptions } = options;
    requireBool("remove_missing", removeMissing);
    requireChunking(textOptions.chunking ?? "tokens");
    for (const [sourceId, text] of Object.entries(sources)) {
      requireStr("source_id", sourceId);
      if (text != null && (typeof text !== "string" || isUnstorable(text) || !pyStrip(text))) {
        throw new ValidationError(`sources[${pyRepr(sourceId)}] must be non-empty text without NUL characters`);
      }
    }
    const synced: SyncedSource[] = [];
    const warnings: InsertWarning[] = [];
    for (const sourceId of Object.keys(sources).sort(comparePy)) {
      const text = sources[sourceId];
      if (text == null) continue;
      const version = ids.sourceVersionId(sourceId, ids.contentHash(utf8(text)));
      const current = await this.graph.read((store, ns) => ops.currentVersions(store, ns, sourceId));
      if (current.length === 1 && current[0] === version) {
        synced.push({
          source_id: sourceId,
          status: "unchanged",
          source_version: version,
          source_diff: null,
          result: null,
        });
        continue;
      }
      const result = await this.text(text, { ...textOptions, source_id: sourceId, replace_source: true });
      synced.push({
        source_id: sourceId,
        status: current.length ? "updated" : "added",
        source_version: result.source_version,
        source_diff: result.source_diff,
        result,
      });
      warnings.push(...result.warnings);
    }
    if (removeMissing) {
      for (const sourceId of await this.graph.read((store, ns) => ops.sourceIds(store, ns))) {
        if (Object.hasOwn(sources, sourceId)) continue;
        const at = new Date();
        const removed = await this.graph.write((tx, ns) => ops.removeSource(tx, ns, sourceId, at, at));
        if (removed === null) continue;
        const [retired, notes] = removed;
        const sourceDiff = { kept: [], added: [], retired };
        synced.push({
          source_id: sourceId,
          status: "removed",
          source_version: null,
          source_diff: sourceDiff,
          result: null,
        });
        warnings.push(...notes.map((w) => ({ ...w, source_id: sourceId })));
      }
    }
    return { sources: synced.sort((a, b) => comparePy(a.source_id, b.source_id)), warnings };
  }

  /**
   * Merge ready facts as idempotent upserts, validating every reference before any write.
   *
   * With placeholders, an entity reference that is neither in the facts nor in the graph is stored as a placeholder
   * entity instead of failing the batch, and each one is reported as a "placeholder_created" warning. A later insert
   * or entities.create of an entity with that id fills it in.
   *
   * @param facts (FactsInput): the facts object; relation evidence may omit source_id to cite the call's.
   * @param options (InsertFactsOptions): the source id to record provenance under, event_time, the default event time for relations, preferences, and decisions that carry none of their own, and placeholders.
   * @return (InsertResult): what was inserted.
   */
  async facts(facts: FactsInput, options: InsertFactsOptions = {}): Promise<InsertResult> {
    return traced(
      "selfgraph.insert.facts",
      { "selfgraph.namespace": this.graph.namespace },
      () => this.applyFacts(facts, options),
      insertAttributes,
      this.graph.telemetry,
    );
  }

  /**
   * Validate and apply ready facts, as insert.facts does inside its span.
   *
   * @param facts (FactsInput): the facts object; relation evidence may omit source_id to cite the call's.
   * @param options (InsertFactsOptions): the insert.facts options.
   * @return (InsertResult): what was inserted.
   */
  private async applyFacts(facts: FactsInput, options: InsertFactsOptions): Promise<InsertResult> {
    checkOptions("insert.facts", options, FACTS_KEYS);
    requireOptionalText("source_id", options.source_id);
    const placeholders = options.placeholders ?? false;
    requireBool("placeholders", placeholders);
    const eventTime = parseTime(options.event_time, "event_time");
    const parsed = parseOrThrow(Extraction, inheritSource(facts, options.source_id ?? null), "facts");
    return this.apply(
      parsed,
      {
        source_id: options.source_id ?? null,
        parsed_text: "",
        media_type: "application/octet-stream",
        metadata: null,
        default_event_time: eventTime,
        warnings: [],
        replace_source: false,
      },
      asSchema(options.schema),
      options.schema_mode ?? null,
      options.resolver ?? null,
      options.contradiction ?? null,
      false,
      null,
      placeholders,
    );
  }
}

/**
 * Give relation evidence that names no source the call's source_id.
 *
 * @param facts (unknown): the facts as given.
 * @param sourceId (string | null): the call's source id.
 * @return (unknown): the facts, with each evidence item lacking a source_id citing the call's source.
 */
function inheritSource(facts: unknown, sourceId: string | null): unknown {
  if (sourceId === null || !isPlainObject(facts) || !Array.isArray(facts.relations)) return facts;
  const relations = facts.relations.map((rel: unknown) =>
    isPlainObject(rel) && Array.isArray(rel.evidence)
      ? {
          ...rel,
          evidence: rel.evidence.map((ev: unknown) =>
            isPlainObject(ev) && ev.source_id === undefined ? { ...ev, source_id: sourceId } : ev,
          ),
        }
      : rel,
  );
  return { ...facts, relations };
}
