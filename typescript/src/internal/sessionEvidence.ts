import type { ContextEvidence } from "../models.js";
import { LATE } from "../retrieval.js";

type HeldRecord = Pick<ContextEvidence, "kind" | "id" | "text" | "labels">;

export class SessionEvidence {
  readonly records: HeldRecord[] = [];
  private readonly kept = new Map<string, Map<string, HeldRecord>>();

  /**
   * Hold a numbered retrieve's records in number order, with the labels check_citations reads, sharing one copy of a
   * record already held.
   *
   * @param evidence (readonly ContextEvidence[]): the records, numbered on from the last one held.
   */
  hold(evidence: readonly ContextEvidence[]): void {
    for (const { kind, id, text, labels: all = [] } of evidence) {
      const labels = LATE.filter((label) => all.includes(label));
      const key = `${kind}:${id}:${labels}`;
      const texts = this.kept.get(key) ?? new Map<string, HeldRecord>();
      const record = texts.get(text) ?? { kind, id, text, labels };
      this.kept.set(key, texts.set(text, record));
      this.records.push(record);
    }
  }

  /** Drop every record, so the next number is 1. */
  clear(): void {
    this.records.length = 0;
    this.kept.clear();
  }
}
