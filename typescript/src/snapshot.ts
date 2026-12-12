import { ValidationError } from "./errors.js";
import { isPlainObject, pyRepr } from "./internal/py.js";
import { L_EDGE_KEY, L_ENTITY, L_SCHEMA, L_WRITE_GENERATION, LABELS } from "./labels.js";
import * as ops from "./ops.js";
import type { EdgeWrite, GraphPrimitives, NodeRow, Props } from "./protocols.js";
import { typeName } from "./validate.js";

const SNAPSHOT_VERSION = 1;
const SNAPSHOT_LABELS = LABELS.filter((label) => label !== L_EDGE_KEY && label !== L_WRITE_GENERATION);

export type SnapshotRow = Record<string, unknown>;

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
  for (const label of SNAPSHOT_LABELS) {
    const nodes = await ops.scan(ops.nodeListing(reader, ns, label, {}));
    if (nodes.length) held.push(label);
    for (const props of nodes) rows.push({ kind: "node", label, props: local(props) });
  }
  for (const from_label of held) {
    for (const to_label of held) {
      const edges = await ops.scan((skip, limit) => reader.matchEdges(ns, { from_label, to_label, skip, limit }));
      for (const edge of edges) {
        const { type, from_id, to_id } = edge;
        rows.push({ kind: "edge", type, from_label, from_id, to_label, to_id, props: local(edge.props) });
      }
    }
  }
  const count = (kind: string) => rows.filter((row) => row.kind === kind).length;
  return [...rows, { kind: "end", nodes: count("node"), edges: count("edge") }];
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
 * @return (SnapshotRow[]): the node and edge rows.
 */
export function checkSnapshot(rows: unknown): SnapshotRow[] {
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
  const checked = rows.slice(1, -1) as SnapshotRow[];
  const key = (label: unknown, id: unknown) => JSON.stringify([label, id]);
  const held = new Set(
    checked.filter((row) => row.kind === "node").map((row) => key(row.label, (row.props as Props).id)),
  );
  checked.forEach((row, i) => {
    for (const end of row.kind === "edge" ? ["from", "to"] : []) {
      const [label, id] = [row[`${end}_label`] as string, row[`${end}_id`] as string];
      if (!held.has(key(label, id))) {
        throw new ValidationError(
          `snapshot row ${i + 1} is an edge whose ${end} node ${label} ${pyRepr(id)} is not a node row in the snapshot`,
          { field: "snapshot" },
        );
      }
    }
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

/**
 * Write checked snapshot rows into an empty namespace as stored, keeping a schema the namespace already stores.
 *
 * @param runner (GraphPrimitives): the store, inside a transaction.
 * @param ns (string): the namespace to restore into.
 * @param rows (SnapshotRow[]): node and edge rows from checkSnapshot.
 * @return ({ nodes: number; edges: number }): the nodes and edges written.
 */
export async function restoreRows(
  runner: GraphPrimitives,
  ns: string,
  rows: SnapshotRow[],
): Promise<{ nodes: number; edges: number }> {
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
    if (keepStored && row.label === L_SCHEMA) continue;
    const props: Props = { ...(row.props as Props), ns };
    if (row.kind === "node") {
      const label = row.label as string;
      const extra = label === L_ENTITY ? ((props.type as string | undefined) ?? null) : null;
      const key = JSON.stringify([label, extra]);
      if (!nodes.has(key)) nodes.set(key, { label, extra, rows: [] });
      nodes.get(key)!.rows.push([props.id as string, props]);
    } else {
      const [from, to] = [row.from_label as string, row.to_label as string];
      const key = JSON.stringify([from, to]);
      if (!edges.has(key)) edges.set(key, { from, to, rows: [] });
      edges.get(key)!.rows.push([row.type as string, row.from_id as string, row.to_id as string, props]);
    }
  }
  for (const group of nodes.values()) ops.precheckNodes(runner, ns, group.label, group.rows);
  for (const group of edges.values()) ops.precheckEdges(runner, ns, group.from, group.to, group.rows);
  for (const group of nodes.values())
    await runner.upsertNodes(ns, group.label, group.rows, { extra_label: group.extra });
  for (const group of edges.values()) await runner.createEdges(ns, group.from, group.to, group.rows);
  const count = (groups: Map<string, { rows: unknown[] }>) =>
    [...groups.values()].reduce((n, g) => n + g.rows.length, 0);
  return { nodes: count(nodes), edges: count(edges) };
}

/**
 * Delete every stored node of a namespace with its edges, history, tombstones, and stored schema included.
 *
 * @param runner (GraphPrimitives): the store, inside a transaction.
 * @param ns (string): the namespace to drop.
 * @return ({ nodes: number }): the nodes deleted.
 */
export async function dropRows(runner: GraphPrimitives, ns: string): Promise<{ nodes: number }> {
  await runner.deleteNodesBy(ns, L_WRITE_GENERATION, {});
  let nodes = 0;
  for (const label of SNAPSHOT_LABELS) nodes += await runner.deleteNodesBy(ns, label, {});
  return { nodes };
}
