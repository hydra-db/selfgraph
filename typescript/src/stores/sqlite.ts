import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { errorMessage, maskUri, STORE_KUZU_HINT, StoreError, splitScheme, TransientError } from "../errors.js";
import { pyJsonDumps, pyRepr, pyStr } from "../internal/py.js";
import type { CypherResult, CypherRow } from "../models.js";
import {
  type CountEdgesOptions,
  DEFAULT_MATCH_LIMIT,
  type EdgeRow,
  type EdgeWrite,
  type GraphPrimitives,
  type GraphStore,
  type MatchEdgesOptions,
  type MatchNodesOptions,
  type NodeRow,
  type Props,
  type UpsertNodeOptions,
} from "../protocols.js";
import { AutoCommitStore, quoteLabel, requireIdentifier, requireKeys, sortedEntries } from "./cypherPrimitives.js";
import { docs, edgeRow, firstDoc, mergedCurrentEdge } from "./docRows.js";
import { databasePath } from "./kuzu.js";

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS nodes(ns TEXT NOT NULL, id TEXT NOT NULL, label TEXT NOT NULL, doc TEXT NOT NULL, " +
    "PRIMARY KEY(ns, id)) WITHOUT ROWID",
  "CREATE INDEX IF NOT EXISTS nodes_label ON nodes(label, ns, id)",
  "CREATE TABLE IF NOT EXISTS edges(seq INTEGER PRIMARY KEY, ns TEXT NOT NULL, sid TEXT, etype TEXT NOT NULL, " +
    "from_id TEXT NOT NULL, to_id TEXT NOT NULL, is_current INTEGER, revision INTEGER, doc TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS edges_sid ON edges(ns, sid, revision)",
  "CREATE INDEX IF NOT EXISTS edges_from ON edges(ns, from_id, etype)",
  "CREATE INDEX IF NOT EXISTS edges_to ON edges(ns, to_id, etype)",
];
const EDGES =
  "SELECT r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, r.from_id AS fa, r.to_id AS tb, r.etype AS et";
const NODES = "SELECT n.doc AS doc, n.id AS stored_id, n.ns AS stored_ns";
const JOIN = "edges r JOIN nodes a ON a.ns = r.ns AND a.id = r.from_id JOIN nodes b ON b.ns = r.ns AND b.id = r.to_id";
const BATCH = 500;
const NO_CYPHER = "the sqlite store cannot run Cypher; it has no Cypher engine, so read through the typed calls";
const NO_SQLITE = `SQLiteStore needs node:sqlite, built into Node 22.13 and later; upgrade Node to use it, or ${STORE_KUZU_HINT}`;

const jv = (value: unknown): string => pyJsonDumps(value, { ensureAscii: false, default: pyStr });
const path = (key: string): string => `$.${requireIdentifier(key)}`;
const marks = (values: readonly unknown[]): string => values.map(() => "?").join(", ");
const flag = (value: unknown): number | null => (value == null ? null : value ? 1 : 0);
const bind = (value: unknown): SQLInputValue =>
  (typeof value === "boolean" ? flag(value) : (value ?? null)) as SQLInputValue;

/**
 * Load Node's built-in SQLite module, or raise missing_package on a Node without it.
 *
 * @return (typeof import("node:sqlite")): the module.
 */
function loadSqlite(): typeof import("node:sqlite") {
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  let sqlite: typeof import("node:sqlite") | undefined;
  try {
    if (major > 22 || (major === 22 && minor >= 13))
      sqlite = process.getBuiltinModule?.("node:sqlite") as typeof import("node:sqlite") | undefined;
  } catch {
    sqlite = undefined;
  }
  if (sqlite === undefined) throw new StoreError(NO_SQLITE, { code: "missing_package" });
  return sqlite;
}

/**
 * Add one JSON equality clause per filter entry, in sorted key order.
 *
 * @param alias (string): the table alias whose doc column is filtered.
 * @param equals (Props | null | undefined): the property filter.
 * @param where (string[]): the clauses to extend.
 * @param params (unknown[]): the parameters to extend.
 */
function whereEquals(alias: string, equals: Props | null | undefined, where: string[], params: unknown[]): void {
  for (const [key, value] of sortedEntries(equals)) {
    if (value == null) {
      where.push(`json_type(${alias}.doc, ?) = 'null'`);
      params.push(path(key));
    } else if (typeof value === "object") {
      where.push(`json_extract(${alias}.doc, ?) = json(?)`);
      params.push(path(key), jv(value));
    } else {
      where.push(`json_extract(${alias}.doc, ?) = ?`);
      params.push(path(key), value);
    }
  }
}

export class SQLiteStore extends AutoCommitStore implements GraphStore {
  readonly queryLabels: readonly string[] = [];
  readonly path: string;
  private readonly db: DatabaseSync;
  private inTransaction = false;

  /**
   * Open a SQLite store on a file path, or ":memory:" for a database that lives only in this store.
   *
   * @param file (string): the database file, created with its folder when missing.
   */
  constructor(file = "selfgraph.sqlite") {
    super();
    if (splitScheme(file)[0]) {
      throw new StoreError(
        `SQLiteStore takes a local path, not the server URI ${pyRepr(maskUri(file))}; pass a file path for SQLite`,
        { code: "invalid_setting", field: "uri" },
      );
    }
    const sqlite = loadSqlite();
    this.path = databasePath(file) || ":memory:";
    try {
      if (this.path !== ":memory:") mkdirSync(dirname(this.path), { recursive: true });
      this.db = new sqlite.DatabaseSync(this.path);
      this.db.exec("PRAGMA busy_timeout = 5000");
      if (this.path !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL");
    } catch (exc) {
      throw new StoreError(`could not open SQLite database ${pyRepr(this.path)}`, {
        code: "store_unreachable",
        cause: exc,
      });
    }
  }

  protected async _run(): Promise<CypherResult> {
    throw new StoreError(NO_CYPHER, { code: "unsupported_read" });
  }

  /**
   * Run one SQLite call, raising TransientError for a locked database and StoreError for any other failure.
   *
   * @param call (() => T): the call.
   * @return (T): its result.
   */
  private sqlite<T>(call: () => T): T {
    try {
      return call();
    } catch (exc) {
      const message = errorMessage(exc);
      if (message.includes("database is locked")) {
        throw new TransientError(`SQLite database ${pyRepr(this.path)} is locked by another writer`, {
          code: "write_conflict",
        });
      }
      throw new StoreError(`SQLite statement failed: ${message}`);
    }
  }

  /**
   * Run one statement, turning a SQLite failure into a StoreError.
   *
   * @param sql (string): the statement.
   * @param params (readonly unknown[]): positional parameters.
   * @param write (boolean): return the changed row count instead of the rows.
   * @return (CypherRow[] | number): the rows, or the changed row count for a write.
   */
  private execute(sql: string, params: readonly unknown[] = [], write = false): CypherRow[] | number {
    this.requireOpen();
    return this.sqlite(() => {
      const statement = this.db.prepare(sql);
      const values = params.map(bind);
      return write ? Number(statement.run(...values).changes) : (statement.all(...values) as CypherRow[]);
    });
  }

  private rows(sql: string, params: readonly unknown[] = []): CypherRow[] {
    return this.execute(sql, params) as CypherRow[];
  }

  private write(sql: string, params: readonly unknown[] = []): number {
    return this.execute(sql, params, true) as number;
  }

  private has(ns: string, label: string, id: string): boolean {
    return this.rows("SELECT 1 AS x FROM nodes WHERE ns = ? AND id = ? AND label = ?", [ns, id, label]).length > 0;
  }

  /**
   * Run the statements inside as one SQLite transaction, joining one that is already open.
   *
   * @param fn (() => Promise<T> | T): the statements.
   * @return (Promise<T>): their result, committed on success and rolled back on error.
   */
  private async atomic<T>(fn: () => Promise<T> | T): Promise<T> {
    this.requireOpen();
    if (this.inTransaction) return fn();
    this.sqlite(() => this.db.exec("BEGIN IMMEDIATE"));
    this.inTransaction = true;
    try {
      const out = await fn();
      if (!this.closed) this.sqlite(() => this.db.exec("COMMIT"));
      return out;
    } catch (exc) {
      if (!this.closed) this.sqlite(() => this.db.exec("ROLLBACK"));
      throw exc;
    } finally {
      this.inTransaction = false;
    }
  }

  /**
   * Run one write group at a time as a SQLite transaction, so an insert is all-or-nothing.
   *
   * @param fn ((tx: GraphPrimitives) => Promise<T>): the writes.
   * @return (Promise<T>): their result, committed on success and rolled back on error.
   */
  override async transaction<T>(fn: (tx: GraphPrimitives) => Promise<T>): Promise<T> {
    return super.transaction(() => this.atomic(() => fn(this)));
  }

  async initialize(): Promise<void> {
    await this.atomic(() => {
      for (const stmt of SCHEMA) this.write(stmt);
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  async getNode(ns: string, label: string, id: string): Promise<Props | null> {
    return firstDoc(this.rows(`${NODES} FROM nodes n WHERE ns = ? AND id = ? AND label = ?`, [ns, id, label]));
  }

  async nodeExists(ns: string, label: string, id: string): Promise<boolean> {
    return this.has(ns, label, id);
  }

  async nodesExist(ns: string, label: string, ids: readonly string[]): Promise<Set<string>> {
    const unique = [...new Set(ids)];
    const found = new Set<string>();
    for (let i = 0; i < unique.length; i += BATCH) {
      const batch = unique.slice(i, i + BATCH);
      const sql = `SELECT id FROM nodes WHERE ns = ? AND label = ? AND id IN (${marks(batch)})`;
      for (const row of this.rows(sql, [ns, label, ...batch])) found.add(row.id as string);
    }
    return found;
  }

  async upsertNode(
    ns: string,
    label: string,
    id: string,
    props: Props,
    options: UpsertNodeOptions = {},
  ): Promise<void> {
    await this.upsertNodes(ns, label, [[id, props]], options);
  }

  override async upsertNodes(
    ns: string,
    label: string,
    rows: readonly NodeRow[],
    options: UpsertNodeOptions = {},
  ): Promise<void> {
    if (options.extra_label != null) quoteLabel(options.extra_label);
    for (const [, props] of rows) requireKeys(props);
    await this.atomic(() => {
      for (const [id, props] of rows) {
        this.write(
          "INSERT INTO nodes(ns, id, label, doc) VALUES (?, ?, ?, ?) " +
            "ON CONFLICT(ns, id) DO UPDATE SET label = excluded.label, doc = excluded.doc",
          [ns, id, label, jv(props)],
        );
      }
    });
  }

  /**
   * Write edges between existing nodes; a row with an id and a revision replaces that version in place.
   *
   * @param ns (string): namespace.
   * @param fromLabel (string): source node label.
   * @param toLabel (string): destination node label.
   * @param rows (readonly EdgeWrite[]): (edge type, source id, destination id, properties) rows.
   */
  override async createEdges(
    ns: string,
    fromLabel: string,
    toLabel: string,
    rows: readonly EdgeWrite[],
  ): Promise<void> {
    for (const [, , , props] of rows) requireKeys(props);
    await this.atomic(() => {
      for (const [type, fromId, toId, props] of rows) {
        if (!this.has(ns, fromLabel, fromId) || !this.has(ns, toLabel, toId)) continue;
        const [sid, rev, isc, doc] = [props.id ?? null, props.revision ?? null, flag(props.is_current), jv(props)];
        if (
          sid !== null &&
          rev !== null &&
          this.write(
            "UPDATE edges SET etype = ?, is_current = ?, doc = ? " +
              "WHERE ns = ? AND sid = ? AND revision = ? AND from_id = ? AND to_id = ?",
            [type, isc, doc, ns, sid, rev, fromId, toId],
          )
        ) {
          continue;
        }
        this.write(
          "INSERT INTO edges(ns, sid, etype, from_id, to_id, is_current, revision, doc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          [ns, sid, type, fromId, toId, isc, rev, doc],
        );
      }
    });
  }

  async removeNodeLabel(): Promise<void> {}

  async matchNodes(ns: string, label: string, options: MatchNodesOptions = {}): Promise<Props[]> {
    const where = ["n.ns = ?", "n.label = ?"];
    const params: unknown[] = [ns, label];
    whereEquals("n", options.equals, where, params);
    for (const [key, values] of sortedEntries(options.any_of) as Array<[string, unknown[]]>) {
      if (!values.length) {
        where.push("0");
      } else if (requireIdentifier(key) === "id") {
        where.push(`n.id IN (${marks(values)})`);
        params.push(...values);
      } else {
        where.push(`json_extract(n.doc, ?) IN (${marks(values)})`);
        params.push(path(key), ...values);
      }
    }
    if (options.id_gt != null) {
      where.push("n.id > ?");
      params.push(options.id_gt);
    }
    const sql = `${NODES} FROM nodes n WHERE ${where.join(" AND ")} ORDER BY n.id LIMIT ? OFFSET ?`;
    return docs(this.rows(sql, [...params, options.limit ?? DEFAULT_MATCH_LIMIT, options.skip ?? 0]));
  }

  async countNodesByNs(label: string): Promise<Map<string, number>> {
    const rows = this.rows("SELECT ns, count(*) AS n FROM nodes WHERE label = ? GROUP BY ns", [label]);
    return new Map(rows.map((r) => [r.ns as string, Number(r.n)]));
  }

  async countEdgesByNs(
    fromLabel: string,
    toLabel: string,
    options: CountEdgesOptions = {},
  ): Promise<Map<string, number>> {
    const current = options.current_only ? " AND r.is_current = 1" : "";
    const rows = this.rows(
      `SELECT r.ns AS ns, count(*) AS n FROM ${JOIN} WHERE a.label = ? AND b.label = ?${current} GROUP BY r.ns`,
      [fromLabel, toLabel],
    );
    return new Map(rows.map((r) => [r.ns as string, Number(r.n)]));
  }

  async deleteNode(ns: string, label: string, id: string): Promise<void> {
    await this.deleteNodes(ns, label, [id]);
  }

  async deleteNodes(ns: string, _label: string, ids: readonly string[]): Promise<void> {
    await this.atomic(() => {
      for (let i = 0; i < ids.length; i += BATCH) {
        const batch = ids.slice(i, i + BATCH);
        const m = marks(batch);
        this.write(`DELETE FROM edges WHERE ns = ? AND (from_id IN (${m}) OR to_id IN (${m}))`, [
          ns,
          ...batch,
          ...batch,
        ]);
        this.write(`DELETE FROM nodes WHERE ns = ? AND id IN (${m})`, [ns, ...batch]);
      }
    });
  }

  async deleteNodesBy(ns: string, label: string, equals: Props): Promise<number> {
    const where = ["n.ns = ?", "n.label = ?"];
    const params: unknown[] = [ns, label];
    whereEquals("n", equals, where, params);
    const ids = this.rows(`SELECT n.id AS id FROM nodes n WHERE ${where.join(" AND ")}`, params).map(
      (r) => r.id as string,
    );
    await this.deleteNodes(ns, label, ids);
    return ids.length;
  }

  async createEdge(
    ns: string,
    type: string,
    fromLabel: string,
    fromId: string,
    toLabel: string,
    toId: string,
    props: Props,
  ): Promise<boolean> {
    if (!this.has(ns, fromLabel, fromId) || !this.has(ns, toLabel, toId)) return false;
    await this.createEdges(ns, fromLabel, toLabel, [[type, fromId, toId, props]]);
    return true;
  }

  async getCurrentEdge(ns: string, id: string): Promise<EdgeRow | null> {
    const sql = `${EDGES} FROM edges r WHERE r.ns = ? AND r.sid = ? AND r.is_current = 1 LIMIT 1`;
    const row = this.rows(sql, [ns, id])[0];
    return row ? edgeRow(row) : null;
  }

  async listEdgeVersions(ns: string, id: string): Promise<EdgeRow[]> {
    const sql = `${EDGES} FROM edges r WHERE r.ns = ? AND r.sid = ? ORDER BY r.revision, r.seq`;
    return this.rows(sql, [ns, id]).map(edgeRow);
  }

  async updateCurrentEdge(ns: string, id: string, props: Props): Promise<void> {
    requireKeys(props);
    const merged = await mergedCurrentEdge(this, ns, id, props);
    if (merged === null) return;
    const sets = ["doc = ?"];
    const params: unknown[] = [jv(merged)];
    for (const [field, value] of [
      ["is_current", flag(merged.is_current)],
      ["revision", merged.revision],
    ] as const) {
      if (field in props) {
        sets.push(`${field} = ?`);
        params.push(value);
      }
    }
    this.write(`UPDATE edges SET ${sets.join(", ")} WHERE ns = ? AND sid = ? AND is_current = 1`, [...params, ns, id]);
  }

  async deleteEdges(ns: string, id: string): Promise<number> {
    return this.write("DELETE FROM edges WHERE ns = ? AND sid = ?", [ns, id]);
  }

  async matchEdges(ns: string, options: MatchEdgesOptions): Promise<EdgeRow[]> {
    const where = ["r.ns = ?", "a.label = ?"];
    const params: unknown[] = [ns, options.from_label];
    for (const [clause, value] of [
      ["b.label = ?", options.to_label],
      ["r.etype = ?", options.type],
      ["r.from_id = ?", options.from_id],
      ["r.to_id = ?", options.to_id],
      ["r.sid > ?", options.id_gt],
    ] as const) {
      if (value != null) {
        where.push(clause);
        params.push(value);
      }
    }
    for (const [column, values] of [
      ["r.from_id", options.from_in],
      ["r.to_id", options.to_in],
    ] as const) {
      if (values != null) {
        where.push(values.length ? `${column} IN (${marks(values)})` : "0");
        params.push(...values);
      }
    }
    if (options.current_only) where.push("r.is_current = 1");
    whereEquals("r", options.equals, where, params);
    const sql =
      `${EDGES} FROM ${JOIN} WHERE ${where.join(" AND ")} ` +
      "ORDER BY r.sid, r.revision, r.from_id, r.to_id, r.etype, r.seq LIMIT ? OFFSET ?";
    return this.rows(sql, [...params, options.limit ?? DEFAULT_MATCH_LIMIT, options.skip ?? 0]).map(edgeRow);
  }

  async childNodes(
    ns: string,
    _parentLabel: string,
    parentId: string,
    edgeType: string,
    childLabel: string,
  ): Promise<Props[]> {
    const sql =
      `${NODES} FROM edges r JOIN nodes n ON n.ns = r.ns AND n.id = r.to_id ` +
      "WHERE r.ns = ? AND r.from_id = ? AND r.etype = ? AND n.label = ?";
    return docs(this.rows(sql, [ns, parentId, edgeType, childLabel]));
  }

  async deleteEdgesTouchingByType(ns: string, _label: string, id: string, type: string): Promise<void> {
    this.write("DELETE FROM edges WHERE ns = ? AND etype = ? AND (from_id = ? OR to_id = ?)", [ns, type, id, id]);
  }
}
