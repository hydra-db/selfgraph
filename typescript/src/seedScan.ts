import { constants } from "node:buffer";
import { upperBound } from "./chunking.js";
import type { Entity } from "./models.js";
import type { SeedDoc } from "./retrieval.js";

type Keep = ((entity: Entity) => boolean) & { byType?: boolean };
type Corpus = { n: number; total: number };
type Lists = Map<string, number[]>;

const GREP_CACHE_MAX = 10_000_000;
const indexes = new WeakMap<SeedDoc[], SeedTables | null>();

/**
 * Mark a type filter so the index can evaluate it once per distinct entity type.
 *
 * @param key (function): canonical type key.
 * @param wanted (Set<string>): accepted type keys.
 * @return (Keep): the entity predicate.
 */
export function typeKeep(key: (type: string) => string, wanted: Set<string>): Keep {
  return Object.assign((e: Entity) => wanted.has(key(e.type)), { byType: true });
}

/**
 * Append a document position to a posting list.
 *
 * @param lists (Lists): postings by stem or name.
 * @param key (string): the stem or name.
 * @param i (number): document position.
 * @return (void): nothing.
 */
function append(lists: Lists, key: string, i: number): void {
  const list = lists.get(key);
  if (list) list.push(i);
  else lists.set(key, [i]);
}

class SeedTables {
  readonly postings: Lists = new Map();
  readonly names: Lists = new Map();
  readonly types = new Map<string, Corpus & { entity: Entity }>();
  readonly starts: number[] = [];
  readonly text: string;
  readonly total: number;
  private readonly grep = new Map<string, Uint32Array>();
  private size = 0;

  /** Build the lookups in document order. @param entries (SeedDoc[]): the namespace's seed index. */
  constructor(entries: SeedDoc[]) {
    let offset = 0;
    let total = 0;
    for (const [i, [entity, folded, length, counts, name]] of entries.entries()) {
      for (const term of counts.keys()) append(this.postings, term, i);
      append(this.names, name, i);
      const group = this.types.get(entity.type) ?? { entity, n: 0, total: 0 };
      group.n++;
      group.total += length;
      this.types.set(entity.type, group);
      this.starts.push(offset);
      offset += folded.length + 1;
      total += length;
    }
    this.text = entries.map((entry) => entry[1]).join("\0");
    this.total = total;
  }

  /**
   * Find each document containing the term once, jumping to the next document after a hit.
   *
   * @param term (string): nonempty query token.
   * @return (Uint32Array): positions in document order.
   */
  matches(term: string): Uint32Array {
    const cached = this.grep.get(term);
    if (cached) return cached;
    const hits = [];
    let at = this.text.indexOf(term);
    while (at !== -1) {
      const next = upperBound(this.starts, at);
      hits.push(next - 1);
      if (next === this.starts.length) break;
      at = this.text.indexOf(term, this.starts[next]);
    }
    const found = Uint32Array.from(hits);
    const cost = found.length + term.length + 1;
    if (this.size + cost <= GREP_CACHE_MAX) {
      this.grep.set(term, found);
      this.size += cost;
    }
    return found;
  }
}

/**
 * Cache tables for the lifetime of the seed index unless its texts cannot share a NUL-delimited string.
 *
 * @param entries (SeedDoc[]): documents in index order.
 * @return (SeedTables | null): the lookups or null for an entry scan.
 */
function tables(entries: SeedDoc[]): SeedTables | null {
  const held = indexes.get(entries);
  if (held !== undefined) return held;
  let size = 0;
  for (const [, folded] of entries) {
    size += folded.length + 1;
    if (folded.includes("\0") || size > constants.MAX_STRING_LENGTH) {
      indexes.set(entries, null);
      return null;
    }
  }
  const built = new SeedTables(entries);
  indexes.set(entries, built);
  return built;
}

/**
 * Count all accepted documents, including those with no matching terms.
 *
 * @param tab (SeedTables): cached lookups.
 * @param entries (SeedDoc[]): the namespace's seed index.
 * @param keep (Keep | null): optional entity predicate.
 * @return (object): filtered corpus size, length and membership check.
 */
function corpus(tab: SeedTables, entries: SeedDoc[], keep: Keep | null) {
  if (!keep) return { n: entries.length, total: tab.total, accepts: () => true };
  let n = 0;
  let total = 0;
  if (keep.byType) {
    const types = new Set<string>();
    for (const [type, group] of tab.types) {
      if (!keep(group.entity)) continue;
      types.add(type);
      n += group.n;
      total += group.total;
    }
    return { n, total, accepts: (i: number) => types.has(entries[i][0].type) };
  }
  const flags = entries.map(([entity, , length]) => {
    if (!keep(entity)) return false;
    n++;
    total += length;
    return true;
  });
  return { n, total, accepts: (i: number) => flags[i] };
}

/**
 * Look up positive-score candidates while preserving the original entry order.
 *
 * @param entries (SeedDoc[]): the namespace's seed index.
 * @param terms (Set<string>): query stems.
 * @param exact (Set<string>): tokens matching whole names.
 * @param substrings (string[]): tokens eligible for substring scoring.
 * @param keep (Keep | null): optional entity predicate.
 * @return (object | null): corpus statistics and candidates, or null to scan the entries.
 */
export function lookupSeeds(
  entries: SeedDoc[],
  terms: Set<string>,
  exact: Set<string>,
  substrings: string[],
  keep: Keep | null,
) {
  const tab = tables(entries);
  if (!tab || substrings.some((term) => term.includes("\0"))) return null;
  const { n, total, accepts } = corpus(tab, entries, keep);
  const df = new Map<string, number>();
  const candidates = new Set<number>();
  for (const term of terms) {
    let count = 0;
    for (const i of tab.postings.get(term) ?? []) {
      if (!accepts(i)) continue;
      count++;
      candidates.add(i);
    }
    df.set(term, count);
  }
  for (const name of exact) {
    for (const i of tab.names.get(name) ?? []) if (accepts(i)) candidates.add(i);
  }
  for (const term of substrings) {
    for (const i of tab.matches(term)) if (accepts(i)) candidates.add(i);
  }
  const hits = [...candidates].sort((a, b) => a - b).map((i) => entries[i]);
  return { stats: { n, total, df }, hits };
}
