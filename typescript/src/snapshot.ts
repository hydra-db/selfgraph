import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { inconsistentSnapshot, StoreError, ValidationError } from "./errors.js";
import { isPlainObject, pyRepr } from "./internal/py.js";
import {
  L_CHUNK,
  L_EDGE_KEY,
  L_ENTITY,
  L_ENTITY_KEY,
  L_EVIDENCE,
  L_PROFILE,
  L_SCHEMA,
  L_SOURCE,
  L_SOURCE_COUNT,
  L_SOURCE_VERSION,
  L_TOMBSTONE,
  L_TRACE,
  L_WRITE_GENERATION,
  LABELS,
  preferenceStanceOf,
  R_HAS_PROFILE,
} from "./labels.js";
import type { DropNamespaceResult } from "./models.js";
import * as ops from "./ops.js";
import type { EdgeRow, EdgeWrite, GraphPrimitives, GraphStore, NodeRow, Props } from "./protocols.js";
import { decodeEntity, decodeEvidence, decodeSourceVersion, decodeTombstone, decodeTrace } from "./serde.js";
import { typeName } from "./validate.js";

const SNAPSHOT_VERSION = 1;
const DERIVED_LABELS = [L_WRITE_GENERATION, L_SOURCE_COUNT];
const SNAPSHOT_LABELS = LABELS.filter(
  (label) => label !== L_EDGE_KEY && label !== L_ENTITY_KEY && !DERIVED_LABELS.includes(label),
);
const NODE_DECODERS: Readonly<Record<string, (props: Props) => unknown>> = {
  [L_ENTITY]: decodeEntity,
  [L_EVIDENCE]: decodeEvidence,
  [L_SOURCE_VERSION]: decodeSourceVersion,
  [L_TOMBSTONE]: decodeTombstone,
  [L_TRACE]: (props) => decodeTrace(props, []),
};

export interface SnapshotHeader {
  kind: "snapshot";
  version: number;
  namespace: string;
}

export interface SnapshotNode {
  kind: "node";
  label: string;
  props: Props;
}

export interface SnapshotEdge {
  kind: "edge";
  type: string;
  from_label: string;
  from_id: string;
  to_label: string;
  to_id: string;
  props: Props;
}

export interface SnapshotEnd {
  kind: "end";
  nodes: number;
  edges: number;
}

export type SnapshotRow = SnapshotHeader | SnapshotNode | SnapshotEdge | SnapshotEnd;

export interface SnapshotImport {
  nodes: number;
  edges: number;
}

/**
 * Drop the namespace from stored properties, so a snapshot restores into any namespace.
 *
 * @param props (Props): the stored properties.
 * @return (Props): the properties without ns.
 */
function local(props: Props): Props {
  const { ns: _ns, ...rest } = props;
  return rest;
}

/**
 * Read every stored node and edge of a namespace, versions and timestamps included, as snapshot rows.
 *
 * @param reader (GraphPrimitives): the store.
 * @param ns (string): the namespace.
 * @return (SnapshotRow[]): the header row, nodes by label and id, edges by label pair, then the end row.
 */
export async function snapshotRows(reader: GraphPrimitives, ns: string): Promise<SnapshotRow[]> {
  const rows: SnapshotRow[] = [{ kind: "snapshot", version: SNAPSHOT_VERSION, namespace: ns }];
  const held: string[] = [];
  const labelsOf = new Map<string, Set<string>>();
  for (const label of SNAPSHOT_LABELS) {
    const nodes: Props[] = [];
    for await (const page of ops.scanNodes(reader, ns, label)) nodes.push(...page);
    if (nodes.length) held.push(label);
    for (const props of nodes) {
      const labels = labelsOf.get(props.id as string) ?? new Set<string>();
      labels.add(label);
      labelsOf.set(props.id as string, labels);
      rows.push({ kind: "node", label, props: local(props) });
    }
  }
  for (const from_label of held) {
    for (const row of await labelPairEdges(reader, ns, from_label, held, labelsOf)) rows.push(row);
  }
  const count = (kind: string) => rows.filter((row) => row.kind === kind).length;
  return [...rows, { kind: "end", nodes: count("node"), edges: count("edge") }];
}

/**
 * Refuse a snapshot export from a store that cannot read one committed state, unless the caller allows it.
 *
 * @param store (GraphStore): the store.
 * @param allowInconsistent (boolean): export anyway, with the nodes and the edges read at different moments.
 */
export function requireConsistentExport(store: GraphStore, allowInconsistent: boolean): void {
  if (store.readSnapshot === undefined && !allowInconsistent) throw inconsistentSnapshot(store.constructor.name);
}

/**
 * Read a namespace's snapshot rows inside the store's read snapshot, or as they come from a store with none.
 *
 * @param store (GraphStore): the store.
 * @param ns (string): the namespace.
 * @return (SnapshotRow[]): the header row, node and edge rows, then the end row.
 */
export async function exportRows(store: GraphStore, ns: string): Promise<SnapshotRow[]> {
  if (store.readSnapshot === undefined) return snapshotRows(store, ns);
  return store.readSnapshot((reader) => snapshotRows(reader, ns));
}

/**
 * Read the edges stored from one label, grouped by their target label.
 *
 * @param reader (GraphPrimitives): the store.
 * @param ns (string): the namespace.
 * @param from_label (string): the label edges are read from.
 * @param held (string[]): the labels holding nodes.
 * @param labelsOf (Map<string, Set<string>>): each node id and the labels holding it.
 * @return (Promise<SnapshotEdge[]>): the edges, by target label in held order.
 */
async function labelPairEdges(
  reader: GraphPrimitives,
  ns: string,
  from_label: string,
  held: string[],
  labelsOf: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<SnapshotEdge[]> {
  const edges = await ops.scan((skip, limit) => reader.matchEdges(ns, { from_label, skip, limit }));
  const byTo = new Map<string, typeof edges>();
  const refetch = new Set<string>();
  for (const edge of edges) {
    const candidates = labelsOf.get(edge.to_id);
    if (!candidates?.size) continue;
    if (candidates.size === 1) {
      const toLabel = [...candidates][0]!;
      const bucket = byTo.get(toLabel);
      if (bucket) bucket.push(edge);
      else byTo.set(toLabel, [edge]);
    } else {
      for (const label of candidates) refetch.add(label);
    }
  }
  const grouped: SnapshotEdge[] = [];
  for (const to_label of held) {
    const pairEdges = refetch.has(to_label)
      ? await ops.scan((skip, limit) => reader.matchEdges(ns, { from_label, to_label, skip, limit }))
      : (byTo.get(to_label) ?? []);
    for (const edge of pairEdges) {
      const { type, from_id, to_id } = edge;
      grouped.push({ kind: "edge", type, from_label, from_id, to_label, to_id, props: local(edge.props) });
    }
  }
  return grouped;
}

/**
 * Whether a snapshot row is a well-formed node or edge row.
 *
 * @param row (unknown): the row.
 * @return (boolean): true for a node or edge row.
 */
function validRow(row: unknown): boolean {
  if (!isPlainObject(row) || !isPlainObject(row.props)) return false;
  if (row.kind === "node") return SNAPSHOT_LABELS.includes(row.label as string) && typeof row.props.id === "string";
  return (
    row.kind === "edge" &&
    typeof row.type === "string" &&
    row.type !== "" &&
    SNAPSHOT_LABELS.includes(row.from_label as string) &&
    SNAPSHOT_LABELS.includes(row.to_label as string) &&
    typeof row.from_id === "string" &&
    typeof row.to_id === "string"
  );
}

/**
 * The decoder a read applies to a node or edge row, or null for a row no typed read decodes.
 *
 * @param row (SnapshotNode | SnapshotEdge): a node or edge row.
 * @return (((row: SnapshotNode | SnapshotEdge) => unknown) | null): the decoder, given the row.
 */
function rowDecoder(row: SnapshotNode | SnapshotEdge): ((row: SnapshotNode | SnapshotEdge) => unknown) | null {
  if (row.kind === "node") {
    const decode = NODE_DECODERS[row.label];
    return decode ? (node) => decode(node.props) : null;
  }
  const type = row.type;
  if (row.from_label === L_ENTITY && row.to_label === L_ENTITY && ops.isRelationType(type)) {
    return (edge) => ops.relationOf(edge as unknown as EdgeRow);
  }
  if (row.from_label === L_PROFILE && preferenceStanceOf(type)) {
    return (edge) => ops.preferenceOf(edge as unknown as EdgeRow);
  }
  return null;
}

/**
 * Decode a node or edge row the way a read decodes it, so a malformed row fails before anything is written.
 *
 * @param i (number): the row's index in the snapshot.
 * @param row (SnapshotNode | SnapshotEdge): a node or edge row.
 * @return (void): throws ValidationError naming the row when a read would reject it.
 */
function checkDecodes(i: number, row: SnapshotNode | SnapshotEdge): void {
  try {
    rowDecoder(row)?.(row);
  } catch (err) {
    if (!(err instanceof StoreError)) throw err;
    const what = row.kind === "node" ? `${row.label} node` : `${row.type} edge`;
    throw new ValidationError(
      `snapshot row ${i} holds a malformed ${what} ${pyRepr(row.props.id)} that reads would reject; nothing was written`,
      { field: "snapshot" },
    );
  }
}

/**
 * Check that the snapshot closes with an end row whose counts match its node and edge rows.
 *
 * @param rows (unknown[]): the rows, header first.
 * @return (void): throws ValidationError for a missing end row or a count that differs.
 */
function checkEnd(rows: unknown[]): void {
  const end = rows.length > 1 && isPlainObject(rows.at(-1)) ? (rows.at(-1) as Record<string, unknown>) : {};
  const [nodes, edges] = [end.nodes, end.edges];
  if (end.kind !== "end" || !Number.isInteger(nodes) || !Number.isInteger(edges)) {
    throw new ValidationError(
      "snapshot has no end row with kind 'end' and its node and edge counts, so it may be cut off; nothing was written",
      { field: "snapshot" },
    );
  }
  const kinds = rows.slice(1, -1).map((row) => (isPlainObject(row) ? row.kind : undefined));
  const [heldNodes, heldEdges] = ["node", "edge"].map((kind) => kinds.filter((k) => k === kind).length);
  if (nodes !== heldNodes || edges !== heldEdges) {
    throw new ValidationError(
      `snapshot end row counts ${nodes} nodes and ${edges} edges, but the snapshot holds ${heldNodes} nodes and ${heldEdges} edges, so it may be cut off; nothing was written`,
      { field: "snapshot" },
    );
  }
}

/**
 * Validate snapshot rows: a version 1 header, node rows, edge rows between those nodes, and a matching end row.
 *
 * @param rows (unknown): the rows, as exportSnapshot returns them.
 * @return ((SnapshotNode | SnapshotEdge)[]): the node and edge rows.
 */
export function checkSnapshot(rows: unknown): (SnapshotNode | SnapshotEdge)[] {
  if (!Array.isArray(rows)) {
    throw new ValidationError(`snapshot must be a list of rows, got ${typeName(rows)}`, { field: "snapshot" });
  }
  const head = isPlainObject(rows[0]) ? rows[0] : {};
  if (head.kind !== "snapshot" || head.version !== SNAPSHOT_VERSION) {
    throw new ValidationError(`snapshot row 0 must be a header with kind 'snapshot' and version ${SNAPSHOT_VERSION}`, {
      field: "snapshot",
    });
  }
  checkEnd(rows);
  rows.forEach((row, i) => {
    if (i > 0 && i < rows.length - 1 && !validRow(row)) {
      throw new ValidationError(`snapshot row ${i} is not a valid node or edge row`, { field: "snapshot" });
    }
  });
  const checked = rows.slice(1, -1) as (SnapshotNode | SnapshotEdge)[];
  const key = (label: unknown, id: unknown) => JSON.stringify([label, id]);
  const held = new Set(checked.flatMap((row) => (row.kind === "node" ? [key(row.label, row.props.id)] : [])));
  checked.forEach((row, i) => {
    const ends =
      row.kind === "edge"
        ? [
            ["from", row.from_label, row.from_id],
            ["to", row.to_label, row.to_id],
          ]
        : [];
    for (const [end, label, id] of ends) {
      if (!held.has(key(label, id))) {
        throw new ValidationError(
          `snapshot row ${i + 1} is an edge whose ${end} node ${label} ${pyRepr(id)} is not a node row in the snapshot`,
          { field: "snapshot" },
        );
      }
    }
    checkDecodes(i + 1, row);
  });
  return checked;
}

/**
 * Whether a namespace holds any stored row other than its schema, deletion records included.
 *
 * @param runner (GraphPrimitives): the store.
 * @param ns (string): the namespace.
 * @return (Promise<boolean>): true when a snapshot could not restore into it.
 */
export async function holdsRows(runner: GraphPrimitives, ns: string): Promise<boolean> {
  for (const label of SNAPSHOT_LABELS) {
    if (label !== L_SCHEMA && (await runner.matchNodes(ns, label, { limit: 1 })).length) return true;
  }
  return false;
}

/** Ignore top-level null properties, which native Cypher removes on write. */
function fingerprint(...parts: unknown[]): string {
  const props = parts.pop() as Props;
  parts.push(Object.fromEntries(Object.entries(props).filter(([, value]) => value !== null)));
  const value = JSON.stringify(parts, (_, item) =>
    isPlainObject(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
  return createHash("sha256").update(value).digest("hex");
}

/** Track attempted batches and match only persisted rows during rollback. */
export class ImportReceipt {
  readonly nodes = new Set<string>();
  readonly edges = new Set<string>();

  /** Record a pending node batch. */
  recordNodes(label: string, rows: NodeRow[]): void {
    for (const [, props] of rows) this.nodes.add(fingerprint(label, local(props)));
  }

  /** Record a pending edge batch. */
  recordEdges(from: string, to: string, rows: EdgeWrite[]): void {
    for (const [type, src, dst, props] of rows) {
      this.edges.add(fingerprint(from, to, type, src, dst, local(props)));
    }
  }

  /** Remove unchanged imported rows without detaching another writer's edges. */
  async undo(tx: GraphPrimitives, ns: string): Promise<void> {
    if (!this.nodes.size) return;
    const nodes = new Map<string, string>();
    const protectedIds = new Set<string>();
    const imported: SnapshotEdge[] = [];
    for (const row of await snapshotRows(tx, ns)) {
      if (row.kind === "node" && this.nodes.has(fingerprint(row.label, row.props))) {
        nodes.set(row.props.id as string, row.label);
      } else if (row.kind === "edge") {
        const key = fingerprint(row.from_label, row.to_label, row.type, row.from_id, row.to_id, row.props);
        if (!this.edges.has(key)) {
          protectedIds.add(row.from_id);
          protectedIds.add(row.to_id);
        } else {
          imported.push(row);
        }
      }
    }
    if (!nodes.size && !imported.length) return;
    for (const edge of imported) {
      const { id, revision } = edge.props;
      if (edge.type === R_HAS_PROFILE && (protectedIds.has(edge.to_id) || !nodes.has(edge.to_id))) {
        protectedIds.add(edge.from_id);
      } else if (typeof id === "string" && typeof revision === "number") {
        await tx.deleteEdges(ns, id, [revision]);
      }
    }
    for (const id of protectedIds) nodes.delete(id);
    await this.deleteNodes(tx, ns, nodes);
    await ops.bumpWriteGeneration(tx, ns);
  }

  /** Group unchanged nodes by label for deletion. */
  private async deleteNodes(tx: GraphPrimitives, ns: string, nodes: Map<string, string>): Promise<void> {
    const batches = new Map<string, string[]>();
    for (const [id, label] of nodes) {
      if (!batches.has(label)) batches.set(label, []);
      batches.get(label)!.push(id);
    }
    for (const [label, ids] of batches) await tx.deleteNodes(ns, label, ids);
  }
}

export const migrationReceipt = new AsyncLocalStorage<ImportReceipt>();

/**
 * Write checked snapshot rows into an empty namespace as stored, keeping a schema the namespace already stores.
 *
 * @param runner (GraphPrimitives): the store, inside a transaction.
 * @param ns (string): the namespace to restore into.
 * @param rows ((SnapshotNode | SnapshotEdge)[]): node and edge rows from checkSnapshot.
 * @return (SnapshotImport): the nodes and edges written.
 */
export async function restoreRows(
  runner: GraphPrimitives,
  ns: string,
  rows: (SnapshotNode | SnapshotEdge)[],
): Promise<SnapshotImport> {
  if (await holdsRows(runner, ns)) {
    throw new ValidationError(
      `cannot import a snapshot into namespace ${pyRepr(ns)}: it already holds data; import into an empty namespace`,
      { field: "namespace" },
    );
  }
  const nodes = new Map<string, { label: string; extra: string | null; rows: NodeRow[] }>();
  const edges = new Map<string, { from: string; to: string; rows: EdgeWrite[] }>();
  const keepStored = (await runner.getNode(ns, L_SCHEMA, L_SCHEMA)) !== null;
  for (const row of rows) {
    if (keepStored && row.kind === "node" && row.label === L_SCHEMA) continue;
    const props: Props = { ...row.props, ns };
    if (row.kind === "node") {
      const label = row.label;
      const extra = label === L_ENTITY ? ((props.type as string | undefined) ?? null) : null;
      const key = JSON.stringify([label, extra]);
      if (!nodes.has(key)) nodes.set(key, { label, extra, rows: [] });
      nodes.get(key)!.rows.push([props.id as string, props]);
    } else {
      const [from, to] = [row.from_label, row.to_label];
      const key = JSON.stringify([from, to]);
      if (!edges.has(key)) edges.set(key, { from, to, rows: [] });
      edges.get(key)!.rows.push([row.type, row.from_id, row.to_id, props]);
    }
  }
  for (const group of nodes.values()) ops.precheckNodes(runner, ns, group.label, group.rows);
  for (const group of edges.values()) ops.precheckEdges(runner, ns, group.from, group.to, group.rows);
  const receipt = migrationReceipt.getStore();
  for (const group of nodes.values()) {
    receipt?.recordNodes(group.label, group.rows);
    await runner.upsertNodes(ns, group.label, group.rows, { extra_label: group.extra });
  }
  for (const group of edges.values()) {
    receipt?.recordEdges(group.from, group.to, group.rows);
    await runner.createEdges(ns, group.from, group.to, group.rows);
  }
  const count = (groups: Map<string, { rows: unknown[] }>) =>
    [...groups.values()].reduce((n, g) => n + g.rows.length, 0);
  return { nodes: count(nodes), edges: count(edges) };
}

/** Count current and historical edges for a namespace drop. */
async function dropEdgeCounts(runner: GraphPrimitives, ns: string): Promise<Record<string, number>> {
  const edges: Record<string, number> = {};
  const versions = await runner.countEdgeVersionsInNs(ns);
  for (const [from, to, current, count] of versions) {
    if (to !== L_ENTITY || (from !== L_ENTITY && from !== L_PROFILE)) continue;
    const name = from === L_ENTITY ? "relation" : "preference";
    const key = current ? `${name}s` : `${name}_history`;
    edges[key] = (edges[key] ?? 0) + count;
  }
  return edges;
}

/**
 * Delete every stored node of a namespace with its edges, history, tombstones, and stored schema included.
 *
 * @param runner (GraphPrimitives): the store, inside a transaction unless dryRun.
 * @param ns (string): the namespace to drop.
 * @param dryRun (boolean): count what a drop would delete and write nothing.
 * @return (Omit<DropNamespaceResult, "namespace">): the nodes deleted, the counts by kind, and whether a stored schema was deleted.
 */
export async function dropRows(
  runner: GraphPrimitives,
  ns: string,
  dryRun = false,
): Promise<Omit<DropNamespaceResult, "namespace">> {
  const edges = await dropEdgeCounts(runner, ns);
  let held = new Map<string, number>();
  if (dryRun) {
    for (const label of SNAPSHOT_LABELS) held.set(label, await runner.countNodesInNs(ns, label));
  } else if (runner.deleteNamespaceNodes) {
    held = await runner.deleteNamespaceNodes(ns, [...DERIVED_LABELS, ...SNAPSHOT_LABELS]);
    for (const label of DERIVED_LABELS) held.delete(label);
  } else {
    for (const label of DERIVED_LABELS) await runner.deleteNodesBy(ns, label, {});
    for (const label of SNAPSHOT_LABELS) held.set(label, await runner.deleteNodesBy(ns, label, {}));
  }
  const count = (label: string) => held.get(label) ?? 0;
  return {
    dry_run: dryRun,
    nodes: [...held.values()].reduce((n, c) => n + c, 0),
    entities: count(L_ENTITY),
    relations: edges.relations ?? 0,
    relation_history: edges.relation_history ?? 0,
    preferences: edges.preferences ?? 0,
    preference_history: edges.preference_history ?? 0,
    decisions: count(L_TRACE),
    sources: count(L_SOURCE),
    source_versions: count(L_SOURCE_VERSION),
    passages: count(L_CHUNK),
    tombstones: count(L_TOMBSTONE),
    has_schema: count(L_SCHEMA) > 0,
  };
}
