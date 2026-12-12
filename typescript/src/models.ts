import { z } from "zod";

import { ValidationError } from "./errors.js";
import { canonicalEntityId, normalizeRelType } from "./ids.js";
import { comparePy, cpLen, isPlainObject, pyRepr, pyStrip } from "./internal/py.js";
import { parseIso, toIso } from "./internal/time.js";
import { STANCES } from "./labels.js";
import {
  didYouMean,
  hasSurrogate,
  isBlank,
  keyHint,
  rejectProtoKeys,
  requireCleanJson,
  requireJsonDepth,
  requireNoControl,
  requireUnit,
  suggestKey,
} from "./validate.js";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | readonly JsonValue[]
  | { [key: string]: JsonValue };

export type DeepReadonly<T> = T extends Date
  ? T
  : T extends ReadonlyArray<infer U>
    ? ReadonlyArray<DeepReadonly<U>>
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T;
export type JsonObject = { [key: string]: JsonValue };

export const JsonValue: z.ZodType<JsonValue> = z.json() as z.ZodType<JsonValue>;

export const Stance = z.enum(STANCES);
export type Stance = z.infer<typeof Stance>;

export const Status = z.enum(["active", "completed", "reversed"]);
export type Status = z.infer<typeof Status>;

export const DEFAULT_STANCE: Stance = "preference";
export const DEFAULT_STATUS: Status = "completed";

export const LLM_DEFAULTS = { temperature: 0, max_retries: 3, timeout: 120, concurrency: 4 } as const;

export const DateTimeInput = z.union([z.date(), z.string()]).transform((value, ctx) => {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      ctx.addIssue({ code: "custom", message: "invalid date" });
      return z.NEVER;
    }
    return value;
  }
  try {
    const parsed = parseIso(value);
    toIso(parsed);
    return parsed;
  } catch {
    ctx.addIssue({ code: "custom", message: `Invalid ISO 8601 string: ${JSON.stringify(value)}` });
    return z.NEVER;
  }
});
export type DateTimeInput = z.input<typeof DateTimeInput>;

const nullable = <T extends z.ZodType>(schema: T) => schema.nullish().transform((v) => v ?? null);
export const optString = nullable(z.string());
const optNumber = nullable(z.number());
export const optInt = nullable(z.number().int());
const optDate = nullable(DateTimeInput);
const props = <V extends z.ZodType<JsonValue>>(label: string, values?: V) =>
  z.preprocess(
    (value: Record<string, z.input<V>> | undefined) => {
      rejectProtoKeys(value);
      if (values === undefined) requireJsonDepth(label, value);
      return value;
    },
    z
      .record(z.string(), values ?? (JsonValue as unknown as V))
      .default({})
      .transform((value) => {
        requireCleanJson(label, value);
        return value;
      }),
  );

const entityText = z.string().transform((value) => {
  if (!value || isBlank(value)) {
    throw new ValidationError(
      "entity type and name cannot be empty; an entity needs both, e.g. type='Person', name='Jane Doe'",
    );
  }
  return pyStrip(value);
});

const noControl = (label: string) =>
  z.string().transform((value) => {
    requireNoControl(label, value);
    return value;
  });

export interface Evidence {
  source_id: string;
  source_version: string;
  chunk_id: string | null;
  quote: string | null;
  start_offset: number | null;
  end_offset: number | null;
  confidence: number | null;
}

export const EvidenceSchema = z.object({
  source_id: z.string(),
  source_version: z.string(),
  chunk_id: optString,
  quote: optString,
  start_offset: optNumber,
  end_offset: optNumber,
  confidence: optNumber,
});

export interface Entity {
  warnings: InsertWarning[];
  id: string;
  type: string;
  name: string;
  aliases: string[];
  external_ids: Record<string, string>;
  properties: JsonObject;
  source_count: number;
  created_at: Date;
  updated_at: Date;
  relevance: number | null;
  relevance_at: Date | null;
  placeholder: boolean;
}

export interface Certification {
  by: string;
  at: Date;
  until: Date | null;
}

export interface Relation {
  warnings: InsertWarning[];
  id: string;
  revision: number;
  from_entity: string;
  type: string;
  to_entity: string;
  properties: JsonObject;
  event_time: Date | null;
  created_at: Date;
  is_current: boolean;
  source_count: number;
  invalidated_at: Date | null;
  invalidated_by: string | null;
  invalidated_known_at: Date | null;
  relevance: number | null;
  relevance_at: Date | null;
  certified_at: Date | null;
  certified_by: string | null;
  certifications: Certification[];
}

export interface Preference {
  warnings: InsertWarning[];
  id: string;
  revision: number;
  profile_id: string;
  subject_entity: string;
  stance: Stance;
  key: string;
  value_entity: string;
  about_entity: string | null;
  strength: number | null;
  properties: JsonObject;
  event_time: Date | null;
  created_at: Date;
  is_current: boolean;
  invalidated_at: Date | null;
  invalidated_by: string | null;
  invalidated_known_at: Date | null;
}

export interface DecisionStep {
  order: number;
  relation_id: string;
  from_entity: string;
  to_entity: string;
}

export interface DecisionTrace {
  warnings: InsertWarning[];
  id: string;
  actor_entity: string | null;
  title: string;
  summary: string | null;
  rationale: string | null;
  status: Status;
  outcome_entity: string | null;
  alternative_entities: string[];
  steps: DecisionStep[];
  event_time: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface InsertWarning {
  code: string;
  message: string;
  source_id: string | null;
  chunk_id: string | null;
  merge_id: string | null;
}

/**
 * An insert warning not tied to a source or chunk.
 *
 * @param code (string): the warning code.
 * @param message (string): the warning message.
 * @return (InsertWarning): the warning.
 */
export function insertWarning(code: string, message: string): InsertWarning {
  return { code, message, source_id: null, chunk_id: null, merge_id: null };
}

export interface MergeRewrite {
  kind: "relation" | "preference" | "decision";
  id: string;
  original: JsonObject;
  rewritten: JsonObject;
  existed: boolean;
  dropped: boolean;
  evidence: Evidence[];
  evidence_via: string[][];
}

export interface MergeRecord {
  id: string;
  survivor_id: string;
  absorbed_id: string;
  absorbed: JsonObject;
  reason: string;
  confidence: number;
  source_id: string | null;
  source_ids: string[];
  added_aliases: string[];
  added_external_ids: string[];
  added_properties: string[];
  rewrites: MergeRewrite[];
  created_at: Date;
  reverted_at: Date | null;
}

export interface SourceDiff {
  kept: string[];
  added: string[];
  retired: string[];
}

export interface SourceVersion {
  id: string;
  source_id: string;
  media_type: string;
  metadata: JsonObject;
  event_time: Date | null;
  created_at: Date;
}

export interface Tombstone {
  id: string;
  kind: "entity" | "relation";
  type: string;
  cause: "delete" | "prune" | "dedupe";
  deleted_at: Date;
  from_entity: string | null;
  to_entity: string | null;
}

export const TIMELINE_CHANGES = [
  "entity_created",
  "relation_added",
  "relation_revised",
  "relation_retired",
  "relation_certified",
  "relation_uncertified",
  "preference_added",
  "preference_revised",
  "preference_retired",
  "decision_created",
  "decision_updated",
  "entity_merged",
  "entity_unmerged",
  "source_version_added",
  "entity_deleted",
  "relation_deleted",
] as const;
export type TimelineChange = (typeof TIMELINE_CHANGES)[number];

export interface TimelineEvent {
  at: Date;
  change: TimelineChange;
  record: Entity | Relation | Preference | DecisionTrace | MergeRecord | SourceVersion | Tombstone;
}

export interface GraphDiff {
  since: Date;
  until: Date;
  relations_added: Relation[];
  relations_retired: Relation[];
  relations_revised: Relation[];
  entities_created: Entity[];
  relations_certified: Relation[];
  relations_uncertified: Relation[];
  preferences_added: Preference[];
  preferences_revised: Preference[];
  preferences_retired: Preference[];
  decisions_created: DecisionTrace[];
  decisions_updated: DecisionTrace[];
  entities_merged: MergeRecord[];
  entities_unmerged: MergeRecord[];
  source_versions_added: SourceVersion[];
  entities_deleted: Tombstone[];
  relations_deleted: Tombstone[];
  limitations: string[];
  next_cursor: string | null;
}

export interface InsertResult {
  source_id: string | null;
  source_version: string | null;
  created_at: Date;
  entities: Entity[];
  relations: Relation[];
  preferences: Preference[];
  decisions: DecisionTrace[];
  warnings: InsertWarning[];
  merges: MergeRecord[];
  tiers: Record<string, string>;
  source_diff: SourceDiff | null;
}

export type SyncStatus = "unchanged" | "added" | "updated" | "removed" | "failed";

export interface SyncedSource {
  source_id: string;
  status: SyncStatus;
  source_version: string | null;
  source_diff: SourceDiff | null;
  result: InsertResult | null;
}

export interface SyncResult {
  sources: SyncedSource[];
  warnings: InsertWarning[];
}

export interface CodeLimits {
  files: number;
  file_bytes: number;
  total_bytes: number;
  entries: number;
  entities: number;
  relations: number;
}

export const CODE_LIMITS: Readonly<CodeLimits> = Object.freeze({
  files: 5000,
  file_bytes: 1_048_576,
  total_bytes: 52_428_800,
  entries: 200_000,
  entities: 200_000,
  relations: 500_000,
});

export interface CodeSkip {
  path: string;
  reason: string;
  message: string;
}

export interface CodeNotice {
  path: string;
  line: number | null;
  code: string;
  message: string;
}

export interface CodeFile {
  path: string;
  status: SyncStatus;
  language: string | null;
  source_version: string | null;
  entities: number;
  relations: number;
  source_diff: SourceDiff | null;
}

export interface CodeTotals {
  files: Record<string, number>;
  skipped: number;
  entities: number;
  relations: number;
  retired: number;
}

export interface CodeIndexResult {
  roots: string[];
  files: CodeFile[];
  skipped: CodeSkip[];
  notices: CodeNotice[];
  ignored: number;
  warnings: InsertWarning[];
  totals: CodeTotals;
}

export interface UnmergeResult {
  merge: MergeRecord;
  entity: Entity;
  survivor: Entity | null;
  relations: Relation[];
  preferences: Preference[];
  decisions: DecisionTrace[];
}

export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}

export interface DeleteResult {
  warnings: InsertWarning[];
  deleted_entities: number;
  deleted_relation_versions: number;
  deleted_decisions: number;
  deleted_preference_versions: number;
  restored_relations: number;
}

export interface DecayResult {
  dry_run: boolean;
  half_life_days: number;
  now: Date;
  entities: Record<string, number>;
  relations: Record<string, number>;
  updated_entities: number;
  updated_relations: number;
}

export interface PruneResult {
  dry_run: boolean;
  entity_ids: string[];
  relation_ids: string[];
  /** The certified relations kept, with the entities they connect, unless include_certified was set. */
  certified: string[];
  /** The live merge records a removed entity takes with it, whose unmerge is then lost. */
  merge_ids: string[];
  /** Each relation that keeps its newest version with how many older versions retired_before removes. */
  retired_versions: Record<string, number>;
  /** The delete counts; absent on a dry run. */
  deleted?: DeleteResult;
  note: string | null;
}

export interface DedupeGroup {
  from_entity: string;
  type: string;
  to_entity: string;
  survivor: string;
  duplicates: string[];
  conflicts: Record<string, string[]>;
  versions_lost: Record<string, number>;
}

export interface DedupeResult {
  dry_run: boolean;
  groups: DedupeGroup[];
  /** The groups left alone because one of their relations is certified. */
  certified: DedupeGroup[];
  /** The delete counts; absent on a dry run. */
  deleted?: DeleteResult;
  note: string | null;
}

export interface MigrateAttributesResult {
  dry_run: boolean;
  entities: number;
  conflicts: string[];
}

export interface RenameTypeResult {
  dry_run: boolean;
  old: string;
  new: string;
  entities: number;
  relations: number;
  preferences: number;
  decisions: number;
  /** The new ids that are already stored; an apply with any fails before writing. */
  conflicts: string[];
  warnings: InsertWarning[];
}

export interface RetypeResult {
  entity: Entity;
  old_id: string;
  old_type: string;
  relations: number;
  preferences: number;
  decisions: number;
  warnings: InsertWarning[];
}

export interface DuplicateEntityGroup {
  entities: string[];
  reason: "external_id" | "alias" | "similarity";
  confidence: number;
}

export type CypherRow = Record<string, JsonValue | bigint>;

export interface CypherResult {
  columns: string[];
  /** Row values; an integer beyond Number.MAX_SAFE_INTEGER, such as a HydraDB internal id, is a bigint (toJsonable renders it as a string). */
  rows: CypherRow[];
  counters: Record<string, number>;
  warnings: string[];
}

const EntityInputObject = z.strictObject({
  id: optString,
  type: entityText,
  name: entityText,
  aliases: z.array(noControl("entity alias")).default([]),
  external_ids: props("entity property and external id", z.string()),
  properties: props("entity property and external id"),
});
export const EntityInput = z.preprocess(
  (value: Omit<z.input<typeof EntityInputObject>, "type"> & { type?: string }) => {
    if (isPlainObject(value) && value.type === undefined && typeof value.id === "string") {
      const id = canonicalEntityId(value.id);
      return { ...value, type: id.slice(0, id.indexOf(":")) };
    }
    return value;
  },
  EntityInputObject,
);
export type EntityInput = DeepReadonly<z.input<typeof EntityInput>>;
export type ParsedEntityInput = z.output<typeof EntityInput>;

export const EvidenceInput = z.strictObject({
  source_id: noControl("evidence source_id"),
  chunk_id: nullable(noControl("evidence chunk_id")),
  quote: nullable(z.string()).transform((value) => {
    if (value !== null && hasSurrogate(value)) {
      throw new ValidationError("evidence quote cannot contain unpaired surrogate characters");
    }
    return value;
  }),
  start_offset: nullable(z.number().int()),
  end_offset: nullable(z.number().int()),
  confidence: nullable(z.number()).transform((value) => {
    if (value !== null) requireUnit("evidence confidence", value, true);
    return value;
  }),
});
export type EvidenceInput = DeepReadonly<z.input<typeof EvidenceInput>>;
export type ParsedEvidenceInput = z.output<typeof EvidenceInput>;

export const CertificationInput = z
  .strictObject({
    by: z.string().transform((value) => {
      if (!pyStrip(value)) throw new ValidationError("certification by must be a non-empty string");
      requireNoControl("certification by", value);
      return value;
    }),
    at: optDate,
    until: optDate,
  })
  .transform((value) => {
    if (value.at === null) throw new ValidationError("certification at must be a datetime or ISO 8601 text");
    if (value.at.getTime() > Date.now()) throw new ValidationError("certification at must not be in the future");
    return value as typeof value & { at: Date };
  });
export type CertificationInput = DeepReadonly<z.input<typeof CertificationInput>>;
export type ParsedCertificationInput = z.output<typeof CertificationInput>;

export const RelationInput = z.strictObject({
  id: optString,
  from_entity: z.string(),
  type: z.string().transform(normalizeRelType),
  to_entity: z.string(),
  properties: props("relation property"),
  event_time: optDate,
  evidence: z.array(EvidenceInput).default([]),
  certifications: z
    .array(CertificationInput)
    .optional()
    .transform((value) => (value?.length ? value : undefined)),
});
export type RelationInput = DeepReadonly<z.input<typeof RelationInput>>;
export type ParsedRelationInput = z.output<typeof RelationInput>;

export const PreferenceInput = z.strictObject({
  id: optString,
  subject_entity: z.string(),
  stance: Stance.default(DEFAULT_STANCE),
  key: noControl("preference key"),
  value_entity: z.string(),
  about_entity: optString,
  strength: optNumber,
  properties: props("preference property"),
  event_time: optDate,
});
export type PreferenceInput = DeepReadonly<z.input<typeof PreferenceInput>>;
export type ParsedPreferenceInput = z.output<typeof PreferenceInput>;

export const DecisionTraceInput = z.strictObject({
  id: optString,
  title: z.string(),
  steps: z.array(z.string()).default([]),
  actor_entity: optString,
  summary: optString,
  rationale: optString,
  outcome_entity: optString,
  alternative_entities: z.array(z.string()).default([]),
  status: nullable(Status),
  event_time: optDate,
});
export type DecisionTraceInput = DeepReadonly<z.input<typeof DecisionTraceInput>>;
export type ParsedDecisionTraceInput = z.output<typeof DecisionTraceInput>;

export const Extraction = z.strictObject({
  entities: z.array(EntityInput).default([]),
  relations: z.array(RelationInput).default([]),
  preferences: z.array(PreferenceInput).default([]),
  decisions: z.array(DecisionTraceInput).default([]),
});
export type Extraction = DeepReadonly<z.input<typeof Extraction>>;
export type ParsedExtraction = z.output<typeof Extraction>;
export type FactsInput = Omit<Extraction, "relations"> & {
  readonly relations?: ReadonlyArray<
    Omit<RelationInput, "evidence"> & {
      readonly evidence?: ReadonlyArray<Omit<EvidenceInput, "source_id"> & { readonly source_id?: string }>;
    }
  >;
};

const DIRECT_PROVIDERS = [
  "anthropic",
  "openai",
  "gemini",
  "google",
  "mistral",
  "xai",
  "deepseek",
  "cohere",
  "perplexity",
];
const KNOWN_PROVIDERS = [
  ...DIRECT_PROVIDERS,
  "azure",
  "bedrock",
  "cerebras",
  "fireworks",
  "fireworks_ai",
  "gateway",
  "groq",
  "ollama",
  "openrouter",
  "together_ai",
  "togetherai",
  "vertex",
  "vertex_ai",
];
const SAME_PROVIDER: Record<string, string> = { google: "gemini" };

/**
 * Find a known provider prefix on a first-party provider's model that names another provider, such as gemini/x. Routers (openrouter, groq, together, and the like) and any provider with a base_url take vendor-prefixed models, so only a first-party provider without a base_url is checked, and only against a known provider prefix.
 *
 * @param provider (string): the configured provider.
 * @param model (string): the configured model.
 * @param baseUrl (string | null | undefined): the configured base URL.
 * @return (string | null): the conflicting prefix as written in the model, or null when there is no conflict.
 */
export function conflictingPrefix(provider: string, model: string, baseUrl: string | null | undefined): string | null {
  const i = model.indexOf("/");
  const prefix = model.slice(0, i);
  const own = provider.toLowerCase();
  const other = prefix.toLowerCase();
  if (i < 0 || baseUrl || !DIRECT_PROVIDERS.includes(own) || !KNOWN_PROVIDERS.includes(other)) return null;
  return (SAME_PROVIDER[own] ?? own) !== (SAME_PROVIDER[other] ?? other) ? prefix : null;
}

/**
 * Reject a model prefixed with another provider than a first-party provider's own, such as anthropic with gemini/x.
 *
 * @param provider (string): the configured provider.
 * @param model (string): the configured model.
 * @param baseUrl (string | null | undefined): the configured base URL.
 */
function requireMatchingPrefix(provider: string, model: string, baseUrl: string | null | undefined): void {
  const prefix = conflictingPrefix(provider, model, baseUrl);
  if (prefix !== null) {
    throw new ValidationError(`provider ${pyRepr(provider)} conflicts with model prefix ${pyRepr(prefix)}`, {
      code: "invalid_setting",
      field: "provider",
    });
  }
}

/**
 * Reject an unsupported provider unless a custom endpoint is configured, suggesting the closest one.
 *
 * @param config (object): the provider and optional endpoint.
 */
function requireProvider(config: { provider: string; base_url?: string | null }): void {
  const provider = config.provider.toLowerCase();
  if (KNOWN_PROVIDERS.includes(provider) || config.base_url != null) return;
  const hint = didYouMean(suggestKey(provider, [...KNOWN_PROVIDERS].sort(comparePy), cpLen(provider) < 5 ? 1 : 2));
  throw new ValidationError(`unknown LLM provider ${pyRepr(config.provider)}: use a supported provider${hint}`, {
    code: "invalid_setting",
    field: "provider",
  });
}

const MASK = "**********";
const inspectCustom = Symbol.for("nodejs.util.inspect.custom");

export class SecretStr {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  /** Read the secret in clear. @return (string): the secret. */
  getSecretValue(): string {
    return this.#value;
  }

  toString(): string {
    return MASK;
  }

  toJSON(): string {
    return MASK;
  }

  [inspectCustom](): string {
    return `SecretStr('${MASK}')`;
  }
}

const optSecret = nullable(
  z
    .preprocess((v: string | SecretStr) => (v instanceof SecretStr ? v.getSecretValue() : v), z.string())
    .refine((v) => v !== MASK, "the masked placeholder is not a key; pass the real key")
    .transform((v) => new SecretStr(v)),
);

export const LLMConfig = z
  .strictObject({
    provider: z.string(),
    model: z.string(),
    api_key: optSecret,
    base_url: optString,
    temperature: z.number().default(LLM_DEFAULTS.temperature),
    max_retries: z.number().int().min(0).default(LLM_DEFAULTS.max_retries),
    timeout: z.number().positive().nullable().default(LLM_DEFAULTS.timeout),
    concurrency: z.number().int().min(1).default(LLM_DEFAULTS.concurrency),
  })
  .superRefine((config) => {
    requireMatchingPrefix(config.provider, config.model, config.base_url);
    requireProvider(config);
  });
export type LLMConfig = z.input<typeof LLMConfig>;
export type ParsedLLMConfig = z.output<typeof LLMConfig>;

export const PromptTemplate = z.strictObject({
  system: z.string(),
  user: z.string(),
  version: z.string(),
});
export type PromptTemplate = z.output<typeof PromptTemplate>;

export const ExtractionInstructions = z.strictObject({
  entities: optString,
  relations: optString,
  preferences: optString,
  decisions: optString,
});
export type ExtractionInstructions = z.input<typeof ExtractionInstructions>;

export const ExtractionPrompts = z.strictObject({
  entities: nullable(PromptTemplate),
  relations: nullable(PromptTemplate),
  preferences: nullable(PromptTemplate),
  decisions: nullable(PromptTemplate),
});
export type ExtractionPrompts = z.input<typeof ExtractionPrompts>;

export interface ParsedDocument {
  text: string;
  media_type: string;
  metadata: JsonObject;
}

export interface RetrievalSeed {
  id: string;
  score: number;
  entity: Entity | null;
}

export interface Subgraph {
  entities: Entity[];
  relations: Relation[];
  preferences: Preference[];
  decisions: DecisionTrace[];
}

export interface ContextEvidence {
  n: number;
  kind: "passage" | "relation" | "preference" | "decision" | "entity";
  id: string;
  text: string;
}

export type CitationEvidence =
  | RetrievalResult
  | { readonly evidence?: readonly CitationRecord[] | null }
  | readonly CitationRecord[]
  | null;

type CitationRecord = Pick<ContextEvidence, "n" | "text"> & Partial<Pick<ContextEvidence, "kind" | "id">>;

export type ContextLabel = "certified" | "conflict" | "via_hub" | "reversed";

export interface ContextRecord {
  kind: ContextEvidence["kind"];
  id: string;
  text: string;
  labels: ContextLabel[];
  n: number | null;
}

export interface ContextData {
  subgraph: Subgraph;
  records: ContextRecord[];
}

export interface RelationConflict {
  endpoint: string;
  side: "from" | "to";
  type: string;
  relations: string[];
}

export interface RetrievalResult {
  reason: string | null;
  query: string;
  strategy: string;
  seeds: RetrievalSeed[];
  subgraph: Subgraph;
  context: string;
  tiers: Record<string, string>;
  hubs: string[];
  evidence?: ContextEvidence[];
  context_records: ContextRecord[];
  conflicts: RelationConflict[];
  truncated?: boolean;
}

export interface UnsupportedSentence {
  sentence: string;
  cited: number[];
  missing: string[];
}

export interface CitationReport {
  ok: boolean;
  unknown: number[];
  uncited: string[];
  unsupported: UnsupportedSentence[];
}

export interface SearchPassage {
  source_id: string;
  source_version: string;
  section: string;
  text: string;
}

export interface SearchHit {
  kind: "entity" | "passage";
  id: string;
  score: number;
  matched: string[];
  entity: Entity | null;
  passage: SearchPassage | null;
}

export interface SearchResult {
  reason: string | null;
  query: string;
  hits: SearchHit[];
  tiers: Record<string, string>;
}

export interface EntityMatch {
  entity: Entity;
  score: number;
  matched: "name" | "alias" | "similarity" | "external_id";
}

export interface Neighbor {
  entity: Entity;
  distance: number;
}

export interface NeighborsResult {
  start: Entity;
  neighbors: Neighbor[];
  relations: Relation[];
  truncated: boolean;
}

export interface ImpactedEntity {
  entity: Entity;
  distance: number;
  via: Relation;
}

export interface ImpactResult {
  start: Entity;
  reached: ImpactedEntity[];
  truncated: boolean;
}

export interface ChangeImpactResult {
  changed: Entity[];
  reached: ImpactedEntity[];
  deleted: string[];
  notices: CodeNotice[];
  truncated: boolean;
}

export interface PathStep {
  relation: Relation;
  direction: "out" | "in";
  entity: Entity;
}

export interface PathResult {
  start: Entity;
  end: Entity;
  found: boolean;
  steps: PathStep[];
  truncated?: boolean;
}

export interface TermCoverage {
  term: string;
  status: "entity" | "type" | "definition" | "relation" | "property" | "passage" | "schema_only" | "missing";
  matches: string[];
  certified: boolean;
}

export interface AnswerabilityReport {
  question: string;
  verdict: "answerable" | "partial" | "not_answerable" | "uncertain";
  terms: TermCoverage[];
  missing: string[];
  connected: boolean;
  hub_only: string[][];
  /** Set when the check cannot rule out what embedding seeds would find. */
  note: string | null;
  truncated?: boolean;
}

export interface LintIssue {
  code:
    | "orphan_entity"
    | "unsupported_fact"
    | "stale_decision_step"
    | "type_off_schema"
    | "unresolved_placeholder"
    | "missing_trgm_index";
  count: number;
  sample: string[];
}

export interface Readiness {
  ready: boolean;
  store: string;
  namespace: string;
  reachable: boolean;
  error: string | null;
  has_schema: boolean;
  counts: Partial<ReadinessCounts>;
  lint: LintIssue[];
}

export interface ReadinessCounts {
  entities: number;
  relations: number;
  preferences: number;
  decisions: number;
  sources: number;
  entity_types: Record<string, number>;
  relation_types: Record<string, number>;
}

export interface NamespaceInfo {
  namespace: string;
  entities: number;
  relations: number;
}

/**
 * Strip optional, nullable, default, and transform wrappers off a zod schema.
 *
 * @param schema (z.core.$ZodType): the schema.
 * @return (z.core.$ZodType): the innermost schema.
 */
function unwrapSchema(schema: z.core.$ZodType): z.core.$ZodType {
  let current = schema;
  for (;;) {
    const def = current._zod.def as {
      type: string;
      innerType?: z.core.$ZodType;
      in?: z.core.$ZodType;
      out?: z.core.$ZodType;
    };
    if (def.innerType) current = def.innerType;
    else if (def.type === "pipe" && def.in)
      current = def.in._zod.def.type === "transform" && def.out ? def.out : def.in;
    else return current;
  }
}

/**
 * The declared keys of an object schema, or null when the schema is not an object.
 *
 * @param schema (z.core.$ZodType): the unwrapped schema.
 * @return (Record<string, z.core.$ZodType> | null): the object's shape.
 */
function shapeOf(schema: z.core.$ZodType): Record<string, z.core.$ZodType> | null {
  const def = schema._zod.def as { type: string; shape?: Record<string, z.core.$ZodType> };
  return def.type === "object" && def.shape ? def.shape : null;
}

/**
 * Walk raw input against an object schema and report the first unknown key, depth first in declared order.
 *
 * @param schema (z.core.$ZodType): the schema the value should match.
 * @param value (unknown): the raw input.
 * @param label (string): what the input is, for the message.
 * @param path (string): the location of the value inside the input, such as "entities[0]".
 * @return (ValidationError | null): the error, or null when every key is known.
 */
function unknownKey(schema: z.core.$ZodType, value: unknown, label: string, path = ""): ValidationError | null {
  const shape = shapeOf(unwrapSchema(schema));
  if (shape === null || !isPlainObject(value)) return null;
  const keys = Object.keys(shape);
  const unknown = Object.keys(value)
    .filter((k) => !keys.includes(k))
    .sort(comparePy);
  if (unknown.length) {
    const where = path ? `${label}.${path}` : label;
    return new ValidationError(`unknown key ${pyRepr(unknown[0])} in ${where}${keyHint(unknown[0]!, keys)}`, {
      code: "unknown_key",
      field: path ? `${path}.${unknown[0]}` : unknown[0]!,
    });
  }
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) continue;
    const field = unwrapSchema(shape[key]!);
    const at = path ? `${path}.${key}` : key;
    const def = field._zod.def as { type: string; element?: z.core.$ZodType };
    if (def.type === "array" && def.element) {
      const items = value[key];
      if (!Array.isArray(items)) continue;
      for (const [i, item] of items.entries()) {
        const found = unknownKey(def.element, item, label, `${at}[${i}]`);
        if (found !== null) return found;
      }
    } else {
      const found = unknownKey(field, value[key], label, at);
      if (found !== null) return found;
    }
  }
  return null;
}

/**
 * Parse a value with a zod schema, raising SelfGraph's ValidationError on failure.
 *
 * @param schema (z.ZodType<T>): the schema.
 * @param value (unknown): the value.
 * @param what (string): a label for the error message.
 * @return (T): the parsed value.
 */
export function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const unknown = unknownKey(schema, value, what);
  if (unknown !== null) throw unknown;
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw validationError(`invalid ${what}`, result.error, value);
}

const JSON_TYPES: Record<string, string> = { int: "integer", record: "object", map: "object", tuple: "array" };

/**
 * Render an error location as entities[0].name: keys joined by dots, list indexes in brackets.
 *
 * @param path (readonly PropertyKey[]): the location parts, keys as strings and indexes as numbers.
 * @return (string): the path, or "" at the root.
 */
function errorPath(path: readonly PropertyKey[]): string {
  let out = "";
  for (const part of path) {
    if (typeof part === "number") out += `[${part}]`;
    else out += out ? `.${String(part)}` : String(part);
  }
  return out;
}

/**
 * Join literal choices the way pydantic does: 'a', 'b' or 'c'.
 *
 * @param values (readonly unknown[]): the accepted values.
 * @return (string): the choices.
 */
function choices(values: readonly unknown[]): string {
  const shown = values.map((value) => pyRepr(value));
  return shown.length < 2 ? (shown[0] ?? "") : `${shown.slice(0, -1).join(", ")} or ${shown.at(-1)}`;
}

/**
 * Describe one zod issue in the wording the Python package uses for the same pydantic error.
 *
 * @param issue (z.core.$ZodIssue): the issue.
 * @param value (unknown): the input that was parsed, to tell a missing field from a mistyped one.
 * @return (string): the message, such as "field required" or "expected string".
 */
function issueMessage(issue: z.core.$ZodIssue, value: unknown): string {
  let at: unknown = value;
  for (const part of issue.path)
    at = isPlainObject(at) || Array.isArray(at) ? (at as Record<PropertyKey, unknown>)[part as string] : undefined;
  if (at === undefined && issue.path.length && issue.code !== "custom") return "field required";
  if (issue.code === "invalid_type") return `expected ${JSON_TYPES[issue.expected] ?? issue.expected}`;
  if (issue.code === "invalid_value") return `expected ${choices(issue.values)}`;
  if (
    (issue.code === "too_small" || issue.code === "too_big") &&
    (issue.origin === "number" || issue.origin === "int")
  ) {
    const bound = issue.code === "too_small" ? issue.minimum : issue.maximum;
    const op = issue.code === "too_small" ? ">" : "<";
    return `must be ${op}${issue.inclusive ? "=" : ""} ${String(bound)}`;
  }
  return issue.message.charAt(0).toLowerCase() + issue.message.slice(1);
}

/**
 * Format one zod issue as a "path: message" line, or the message alone at the root.
 *
 * @param issue (z.core.$ZodIssue): the issue.
 * @param value (unknown): the input that was parsed.
 * @return (string): the line.
 */
export function issueLine(issue: z.core.$ZodIssue, value: unknown): string {
  const path = errorPath(issue.path);
  const message = issueMessage(issue, value);
  return path ? `${path}: ${message}` : message;
}

/**
 * Turn a zod error into SelfGraph's ValidationError, one "path: message" line per issue, at the first issue's field. One issue stays inline after the heading; several go on indented lines.
 *
 * @param head (string): what failed, such as "invalid facts".
 * @param error (z.ZodError): the error.
 * @param value (unknown): the input that was parsed.
 * @return (ValidationError): the error.
 */
export function validationError(head: string, error: z.ZodError, value: unknown): ValidationError {
  const lines = error.issues.map((issue) => issueLine(issue, value));
  const message =
    lines.length === 1 ? `${head}: ${lines[0]}` : `${head}:${lines.map((line) => `\n  ${line}`).join("")}`;
  const field = errorPath(error.issues[0]!.path);
  return new ValidationError(message, { cause: error, ...(field ? { field } : {}) });
}

/**
 * Coerce an optional input argument: null and undefined stay null, anything else is parsed.
 *
 * @param schema (z.ZodType<T>): the schema.
 * @param value (unknown): the argument.
 * @param what (string): a label for the error message.
 * @return (T | null): the parsed value, or null.
 */
export function asInput<T>(schema: z.ZodType<T>, value: unknown, what: string): T | null {
  return value === null || value === undefined ? null : parseOrThrow(schema, value, what);
}

/** Check result cell nesting. @param rows (unknown[]): rows. @return (void): nothing. */
export function checkResultDepth(rows: Record<string, unknown>[]): void {
  const pending: [object, number][] = [];
  for (const row of rows) {
    for (const value of Object.values(row)) {
      if (value !== null && typeof value === "object") pending.push([value, 0]);
    }
  }
  while (pending.length) {
    const [value, depth] = pending.pop()!;
    if (depth >= 254) {
      throw new ValidationError("run_cypher result exceeds the maximum nesting depth of 254", { field: "rows" });
    }
    for (const item of Object.values(value)) {
      if (item !== null && typeof item === "object") pending.push([item, depth + 1]);
    }
  }
}
