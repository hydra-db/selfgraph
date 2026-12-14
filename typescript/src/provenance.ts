import { type Chunking, chunkBy, loadTokenizer } from "./chunking.js";
import * as ids from "./ids.js";
import { pyJsonDumps, pyStr, utf8 } from "./internal/py.js";
import { toIso } from "./internal/time.js";
import { childEdgeId, L_CHUNK, L_SOURCE, L_SOURCE_VERSION, R_HAS_CHUNK, R_HAS_VERSION } from "./labels.js";
import type { Evidence, JsonObject } from "./models.js";
import type { GraphPrimitives, NodeRow } from "./protocols.js";
import { evidenceOf } from "./serde.js";

/**
 * Serialize an insert's event_time and metadata the way a new source version stores them.
 *
 * @param metadata (JsonObject | null): the insert's metadata.
 * @param eventTime (Date | null | undefined): the insert's event time.
 * @return ({ event_time: string | null; metadata_json: string }): the version's event_time and metadata_json properties.
 */
export function versionFields(
  metadata: JsonObject | null,
  eventTime: Date | null | undefined,
): { event_time: string | null; metadata_json: string } {
  return {
    event_time: toIso(eventTime),
    metadata_json: pyJsonDumps(metadata ?? {}, { sortKeys: true, default: pyStr }),
  };
}

/**
 * Write the source, content-addressed version, and chunks, leaving the version unlinked until linkVersion.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param args ({ source_id: string; parsed_text: string; media_type: string; metadata: JsonObject | null; created_at: Date; event_time?: Date | null; chunking?: Chunking; incomplete?: boolean }): the source id, parsed text, media type, metadata, insert timestamp (content stored before keeps every field of its first insert), the time the content took effect, "markdown" chunking to split on headings and store each chunk's section, and whether a chunk failed extraction, which marks the version incomplete until linkVersion.
 * @return ([string, Evidence[]]): the source version id and the base evidence.
 */
export async function recordSource(
  runner: GraphPrimitives,
  ns: string,
  args: {
    source_id: string;
    parsed_text: string;
    media_type: string;
    metadata: JsonObject | null;
    created_at: Date;
    event_time?: Date | null;
    chunking?: Chunking;
    incomplete?: boolean;
  },
): Promise<[string, Evidence[]]> {
  const { source_id: sourceId, parsed_text: text } = args;
  const sv = ids.sourceVersionId(sourceId, ids.contentHash(utf8(text)));
  const sourceNode = ids.sourceNodeId(sourceId);

  await runner.upsertNode(ns, L_SOURCE, sourceNode, { id: sourceNode, ns, source_id: sourceId });
  const incomplete = args.incomplete ?? false;
  const stored = await runner.getNode(ns, L_SOURCE_VERSION, sv);
  if (stored === null) {
    await runner.upsertNode(ns, L_SOURCE_VERSION, sv, {
      id: sv,
      ns,
      source_id: sourceId,
      media_type: args.media_type,
      created_at: toIso(args.created_at),
      ...versionFields(args.metadata, args.event_time),
      ...(incomplete ? { incomplete: true } : {}),
    });
  } else if (incomplete && !stored.incomplete) {
    await runner.upsertNode(ns, L_SOURCE_VERSION, sv, { ...stored, incomplete: true });
  }

  await loadTokenizer();
  const chunks: NodeRow[] = chunkBy(text, args.chunking ?? "tokens").map((chunk) => {
    const cid = ids.chunkId(sv, chunk.index);
    return [
      cid,
      {
        id: cid,
        ns,
        index: chunk.index,
        text: chunk.text,
        start_offset: chunk.start_offset,
        end_offset: chunk.end_offset,
        ...(chunk.section === undefined ? {} : { section: chunk.section }),
      },
    ];
  });
  await runner.upsertNodes(ns, L_CHUNK, chunks);
  await runner.createEdges(
    ns,
    L_SOURCE_VERSION,
    L_CHUNK,
    chunks.map(([cid]) => [R_HAS_CHUNK, sv, cid, { ns, id: childEdgeId(R_HAS_CHUNK, cid), revision: 1 }]),
  );

  return [sv, [evidenceOf({ source_id: sourceId, source_version: sv, chunk_id: null })]];
}

/**
 * Stamp and link a recorded version to its source as the insert's last writes, so a failed insert is retried.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the stable id of the source.
 * @param version (string): the source version id recordSource returned.
 * @param fingerprint (string | null): the extraction settings that produced the facts, stored on the version when set.
 * @param incomplete (boolean): a chunk failed extraction; false clears the incomplete mark a failed chunk left.
 */
export async function linkVersion(
  runner: GraphPrimitives,
  ns: string,
  sourceId: string,
  version: string,
  fingerprint: string | null = null,
  incomplete = false,
): Promise<void> {
  const stored = await runner.getNode(ns, L_SOURCE_VERSION, version);
  const changes = {
    ...(fingerprint === null || stored?.extraction_fingerprint === fingerprint
      ? {}
      : { extraction_fingerprint: fingerprint }),
    ...(stored?.incomplete && !incomplete ? { incomplete: null } : {}),
  };
  if (stored !== null && Object.keys(changes).length) {
    await runner.upsertNode(ns, L_SOURCE_VERSION, version, { ...stored, ...changes });
  }
  await runner.createEdge(ns, R_HAS_VERSION, L_SOURCE, ids.sourceNodeId(sourceId), L_SOURCE_VERSION, version, {
    ns,
    id: childEdgeId(R_HAS_VERSION, version),
    revision: 1,
  });
}
