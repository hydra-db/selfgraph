import type { FalkorDB, FalkorDBOptions, Graph, GraphReply, QueryParams } from "falkordb";

import { connectionReason, errorMessage, escapeControls, StoreError, TransientError } from "../errors.js";
import { type CypherLimits, cypherTimeoutError, timeoutMs } from "../internal/cypherGuard.js";
import { Lazy } from "../internal/lazy.js";
import { loadOptional } from "../internal/optional.js";
import { L_EVIDENCE, LABELS } from "../labels.js";
import { type CypherResult, checkResultDepth, type JsonValue } from "../models.js";
import type { GraphStore } from "../protocols.js";
import { checkOptions, keysOf } from "../validate.js";
import {
  autoCommit,
  CONNECT_TIMEOUT,
  CypherPrimitives,
  graphProperties,
  WRITE_COUNTER_NAMES,
} from "./cypherPrimitives.js";

const TRANSIENT_MARKERS = [
  "max pending queries",
  "too many connections",
  "timeout",
  "timed out",
  "busy",
  "deadlock",
  "try again",
];

interface FalkorConnection {
  client: FalkorDB;
  graph: Graph;
}

export interface FalkorDBSocketOptions {
  host?: string;
  port?: number;
  tls?: boolean;
  connectTimeout?: number;
  [option: string]: unknown;
}

export interface FalkorDBStoreOptions {
  graph?: string;
  username?: string;
  password?: string;
  socket?: FalkorDBSocketOptions;
  name?: string;
  pingInterval?: number;
  disableClientInfo?: boolean;
  clientInfoTag?: string;
  retryWritesOnConnectionLoss?: boolean;
}

const OPTION_KEYS = keysOf<FalkorDBStoreOptions>({
  graph: true,
  username: true,
  password: true,
  socket: true,
  name: true,
  pingInterval: true,
  disableClientInfo: true,
  clientInfoTag: true,
  retryWritesOnConnectionLoss: true,
});

function isGraphEntity(value: Record<string, unknown>): boolean {
  return (
    "properties" in value &&
    typeof value.properties === "object" &&
    ("labels" in value || "relationshipType" in value || "sourceId" in value)
  );
}

/**
 * Convert a FalkorDB reply value to plain JSON, keeping an integer beyond Number.MAX_SAFE_INTEGER as a bigint.
 *
 * @param value (unknown): the reply value; integers arrive as bigint.
 * @return (unknown): the plain value.
 */
function toJson(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  if (typeof value === "bigint")
    return value >= Number.MIN_SAFE_INTEGER && value <= Number.MAX_SAFE_INTEGER ? Number(value) : value;
  if (Array.isArray(value)) return value.map(toJson);
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (isGraphEntity(obj)) return toJson(graphProperties(obj.properties as Record<string, unknown>));
    if ("nodes" in obj && ("edges" in obj || "relationships" in obj) && Array.isArray(obj.nodes)) {
      return {
        nodes: (obj.nodes as unknown[]).map(toJson),
        relationships: ((obj.edges ?? obj.relationships) as unknown[]).map(toJson),
      };
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = toJson(v);
    return out;
  }
  return value;
}

export class FalkorDBStore extends autoCommit(CypherPrimitives) implements GraphStore {
  private readonly host: string;
  private readonly port: number;
  private readonly graphName: string;
  private readonly clientOptions: Record<string, unknown>;
  private readonly connection = new Lazy<FalkorConnection>(async () => {
    const mod = await loadOptional<{ FalkorDB?: typeof FalkorDB; default?: { FalkorDB?: typeof FalkorDB } }>(
      "falkordb",
      "the 'falkordb' package is required for FalkorDBStore; npm install falkordb, or add -p falkordb to the npx arguments",
      StoreError,
    );
    const Client = (mod.FalkorDB ?? mod.default?.FalkorDB ?? mod.default) as typeof FalkorDB;
    const given = (this.clientOptions.socket ?? {}) as { connectTimeout?: number };
    const socket = {
      host: this.host,
      port: this.port,
      ...given,
      connectTimeout: given.connectTimeout || CONNECT_TIMEOUT * 1000,
    };
    const connecting = Client.connect({ integers: "bigint", ...this.clientOptions, socket } as FalkorDBOptions);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Timeout connecting to server")), socket.connectTimeout);
    });
    let client: FalkorDB;
    try {
      client = await Promise.race([connecting, deadline]);
    } catch (exc) {
      connecting.then(
        (late) => late.close().catch(() => undefined),
        () => undefined,
      );
      throw exc;
    } finally {
      clearTimeout(timer);
    }
    return { client, graph: client.selectGraph(this.graphName) };
  });

  /**
   * A store for FalkorDB over its Redis protocol, auto-committing with no multi-statement transactions.
   *
   * @param host (string): the FalkorDB host.
   * @param port (number): the FalkorDB port.
   * @param options (FalkorDBStoreOptions): the graph name and any extra FalkorDB.connect options.
   */
  constructor(host = "localhost", port = 6379, options: FalkorDBStoreOptions = {}) {
    super();
    checkOptions("FalkorDBStore", options, OPTION_KEYS);
    const { graph = "selfgraph", ...clientOptions } = options;
    this.host = host;
    this.port = port;
    this.graphName = graph;
    this.clientOptions = clientOptions;
  }

  /**
   * Run one statement, with FalkorDB's per-query timeout when one is given.
   *
   * @param query (string): the statement.
   * @param params (Record<string, unknown> | null): its parameters.
   * @param timeout (number | null): seconds it may run, or null for the server default.
   * @return (CypherResult): the rows.
   */
  protected async _run(
    query: string,
    params?: Record<string, unknown> | null,
    timeout: number | null = null,
  ): Promise<CypherResult> {
    this.requireOpen();
    let graph: Graph;
    try {
      graph = (await this.connection.get()).graph;
    } catch (exc) {
      if (exc instanceof StoreError) throw exc;
      const reason = connectionReason(exc).replace(/^Failed to connect to FalkorDB: /, "");
      throw new StoreError(`failed connecting to FalkorDB at ${this.host}:${this.port}: ${reason}`, {
        cause: exc,
        code: "store_unreachable",
      });
    }
    let res: GraphReply<Record<string, unknown>>;
    try {
      res = await graph.query<Record<string, unknown>>(query, {
        params: (params ?? {}) as QueryParams,
        ...(timeout === null ? {} : { TIMEOUT: timeoutMs(timeout) }),
      });
    } catch (exc) {
      const message = errorMessage(exc);
      if (timeout !== null && message.toLowerCase().includes("timed out")) throw cypherTimeoutError(timeout, exc);
      if (TRANSIENT_MARKERS.some((k) => message.toLowerCase().includes(k))) {
        throw new TransientError(`FalkorDB transient error: ${message}`, { cause: exc, code: "store_busy" });
      }
      throw new StoreError(`FalkorDB query failed: ${escapeControls(message)}`, { cause: exc });
    }
    const columns = res.headers ?? [];
    const rows = (res.data ?? []).map((row) => {
      const out: Record<string, JsonValue> = {};
      for (const col of columns) out[col] = toJson(row[col]) as JsonValue;
      return out;
    });
    const counters: Record<string, number> = {};
    for (const [js, py] of WRITE_COUNTER_NAMES) {
      const v = Math.trunc(Number(res.stats?.[js] ?? 0));
      if (v) counters[py] = v;
    }
    checkResultDepth(rows);
    return { columns, rows, counters, warnings: [] };
  }

  override async runCypher(
    query: string,
    params?: Record<string, JsonValue> | null,
    limits: CypherLimits = {},
  ): Promise<CypherResult> {
    return this._run(query, params, limits.timeout ?? null);
  }

  /** Create the graph key and the id and evidence target indexes, then backfill missing edge keys. */
  async initialize(): Promise<void> {
    await this._run("CREATE (n:_SgInit) DELETE n");
    for (const [label, prop] of [...LABELS.map((label) => [label, "id"]), [L_EVIDENCE, "target_id"]]) {
      try {
        await this._run(`CREATE INDEX ON :${label}(${prop})`);
      } catch (exc) {
        if (
          !(exc instanceof StoreError) ||
          exc.message !== `FalkorDB query failed: Attribute '${prop}' is already indexed`
        ) {
          throw exc;
        }
      }
    }
    await this.backfillEdgeKeys();
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.connection.release((connection) => connection.client.close());
  }
}
