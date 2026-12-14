import { now } from "../internal/time.js";
import type { DateTimeInput, Page, SourceInfo, SourceRetireResult } from "../models.js";
import * as ops from "../ops.js";
import { checkOptions, keysOf, parseTime, requireStr } from "../validate.js";
import { Resource } from "./common.js";
import { requireNotFuture } from "./maintenance.js";

export interface SourceListOptions {
  cursor?: string | null;
  limit?: number;
}

export interface SourceRetireOptions {
  at?: DateTimeInput | null;
}

const LIST_KEYS = keysOf<SourceListOptions>({ cursor: true, limit: true });
const RETIRE_KEYS = keysOf<SourceRetireOptions>({ at: true });

export class Sources extends Resource {
  /**
   * List the stored sources in id order, with their versions and counts of what each backs.
   *
   * @param options (SourceListOptions): the cursor and page size.
   * @return (Page<SourceInfo>): the sources.
   */
  async list(options: SourceListOptions = {}): Promise<Page<SourceInfo>> {
    checkOptions("sources.list", options, LIST_KEYS);
    return this.pageById("source", options, [], (store, ns, window) => ops.listSources(store, ns, window));
  }

  /**
   * Look up a stored source by its id.
   *
   * @param sourceId (string): the source id.
   * @return (SourceInfo | null): the source, or null when the namespace never stored it.
   */
  async get(sourceId: string): Promise<SourceInfo | null> {
    requireStr("source_id", sourceId);
    return this.graph.read((store, ns) => ops.getSource(store, ns, sourceId));
  }

  /**
   * Retire a source as sync retires a removed file: what only it states stops counting, history is kept.
   *
   * @param sourceId (string): the source id.
   * @param options (SourceRetireOptions): at, when the source stopped stating its facts, default now.
   * @return (SourceRetireResult): the retired relations and one warning per retired fact; empty when the source was retired before.
   */
  async retire(sourceId: string, options: SourceRetireOptions = {}): Promise<SourceRetireResult> {
    checkOptions("sources.retire", options, RETIRE_KEYS);
    requireStr("source_id", sourceId);
    const known = now();
    const at = parseTime(options.at, "at") ?? known;
    requireNotFuture("at", at, "retire a source at");
    const { contradiction: mode, caps } = this.graph.contradictionFor(null, this.graph.schema);
    const settle = mode === "supersede" ? caps : null;
    const removed = await this.graph.write((tx, ns) => ops.retireSource(tx, ns, sourceId, at, known, settle));
    const [retired, notes] = removed ?? [[], []];
    const warnings = notes.map((w) => ({ ...w, source_id: sourceId }));
    return { source_id: sourceId, source_diff: { kept: [], added: [], retired }, warnings };
  }
}
