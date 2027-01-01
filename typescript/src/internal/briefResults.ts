import { briefResult } from "../insert.js";
import { DEFAULT_PAGE_LIMIT } from "../resources/common.js";

const RECORDS = ["entities", "relations", "preferences", "decisions", "merges"] as const;

type Bounded = { sources: Array<{ source_id: string; result: Record<string, unknown> | null }>; truncated: boolean };

/** Takes the records out of each insert result of a sync when it comes, keeping what boundedSync shows of them, so a sync of many files does not hold the records of all. */
export class BriefResults {
  private readonly noted = new Map<string, Array<readonly [string, number, string[]]>>();

  /**
   * Take the records out of the results of each sync inside.
   *
   * @param work (() => Promise<T>): the syncs.
   * @return (Promise<T>): what work returns.
   */
  taking<T>(work: () => Promise<T>): Promise<T> {
    return briefResult.run((sourceId, result) => {
      this.noted.set(
        sourceId,
        RECORDS.map((key) => [
          key,
          result[key].length,
          result[key].slice(0, DEFAULT_PAGE_LIMIT).map((record) => record.id),
        ]),
      );
      return { ...result, ...Object.fromEntries(RECORDS.map((key) => [key, []])) };
    }, work);
  }

  /**
   * Put the ids and counts of the taken records into a sync result that boundedSync cut.
   *
   * @param data (Record<string, unknown>): the bounded sync result, changed in place.
   * @return (Record<string, unknown>): the same result, as boundedSync gives it with the records.
   */
  fill(data: Record<string, unknown>): Record<string, unknown> {
    const bounded = data as unknown as Bounded;
    for (const { source_id, result } of bounded.sources) {
      if (result === null) continue;
      for (const [key, count, ids] of this.noted.get(source_id) ?? []) {
        result[key] = ids;
        (result.counts as Record<string, number>)[key] = count;
        if (ids.length < count) result.truncated = bounded.truncated = true;
      }
    }
    return data;
  }
}
