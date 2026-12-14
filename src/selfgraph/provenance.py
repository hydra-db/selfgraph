from __future__ import annotations

import json
from datetime import datetime
from typing import Any

from . import ids as _ids
from ._serde import (
    L_CHUNK,
    L_SOURCE,
    L_SOURCE_VERSION,
    R_HAS_CHUNK,
    R_HAS_VERSION,
    child_edge_id,
    to_iso,
)
from .extraction.chunking import Chunking, chunk_by
from .models import Evidence


def version_fields(metadata: dict[str, Any] | None, event_time: datetime | None) -> dict[str, str | None]:
    """Serialize an insert's event_time and metadata the way a new source version stores them.

    @param metadata (dict[str, Any] | None): the insert's metadata.
    @param event_time (datetime | None): the insert's event time.
    @return (dict[str, str | None]): the version's event_time and metadata_json properties.
    """
    return {"event_time": to_iso(event_time), "metadata_json": json.dumps(metadata or {}, sort_keys=True, default=str)}


async def record_source(
    runner: Any,
    ns: str,
    *,
    source_id: str,
    parsed_text: str,
    media_type: str,
    metadata: dict[str, Any] | None,
    created_at: datetime,
    event_time: datetime | None = None,
    chunking: Chunking = "tokens",
    incomplete: bool = False,
) -> tuple[str, list[Evidence]]:
    """Write the source, content-addressed version, and chunks, leaving the version unlinked until link_version.

    @param runner (Any): the graph runner used to write nodes and relationships.
    @param ns (str): the namespace the source belongs to.
    @param source_id (str): the stable id of the source.
    @param parsed_text (str): the parsed document text to chunk and record.
    @param media_type (str): the media type of the source content.
    @param metadata (dict[str, Any] | None): optional metadata stored on the version.
    @param created_at (datetime): the insert timestamp; content stored before keeps every field of its first insert.
    @param event_time (datetime | None): when the content took effect, stored on the version node when set.
    @param chunking (Chunking): "tokens", or "markdown" to split on headings and store each chunk's section.
    @param incomplete (bool): a chunk failed extraction, so the version is marked incomplete until link_version.
    @return (tuple[str, list[Evidence]]): the source version id and one source-level evidence (chunk_id None).
    """
    sv = _ids.source_version_id(source_id, _ids.content_hash(parsed_text.encode("utf-8")))
    source_node = _ids.source_node_id(source_id)

    await runner.upsert_node(ns, L_SOURCE, source_node, {"id": source_node, "ns": ns, "source_id": source_id})
    stored = await runner.get_node(ns, L_SOURCE_VERSION, sv)
    if stored is None:
        await runner.upsert_node(
            ns,
            L_SOURCE_VERSION,
            sv,
            {
                "id": sv,
                "ns": ns,
                "source_id": source_id,
                "media_type": media_type,
                "created_at": to_iso(created_at),
                **version_fields(metadata, event_time),
                **({"incomplete": True} if incomplete else {}),
            },
        )
    elif incomplete and not stored.get("incomplete"):
        await runner.upsert_node(ns, L_SOURCE_VERSION, sv, {**stored, "incomplete": True})

    chunks = []
    for chunk in chunk_by(parsed_text, chunking):
        cid = _ids.chunk_id(sv, chunk.index)
        chunks.append(
            (
                cid,
                {
                    "id": cid,
                    "ns": ns,
                    "index": chunk.index,
                    "text": chunk.text,
                    "start_offset": chunk.start_offset,
                    "end_offset": chunk.end_offset,
                    **({} if chunk.section is None else {"section": chunk.section}),
                },
            )
        )
    await runner.upsert_nodes(ns, L_CHUNK, chunks)
    await runner.create_edges(
        ns,
        L_SOURCE_VERSION,
        L_CHUNK,
        [(R_HAS_CHUNK, sv, cid, {"ns": ns, "id": child_edge_id(R_HAS_CHUNK, cid), "revision": 1}) for cid, _ in chunks],
    )

    return sv, [Evidence(source_id=source_id, source_version=sv, chunk_id=None)]


async def link_version(
    runner: Any, ns: str, source_id: str, version: str, fingerprint: str | None = None, incomplete: bool = False
) -> None:
    """Stamp and link a recorded version to its source as the insert's last writes, so a failed insert is retried.

    @param runner (Any): the graph runner used to write the relationship.
    @param ns (str): the namespace the source belongs to.
    @param source_id (str): the stable id of the source.
    @param version (str): the source version id record_source returned.
    @param fingerprint (str | None): the extraction settings that produced the facts, stored on the version when set.
    @param incomplete (bool): a chunk failed extraction; False clears the incomplete mark a failed chunk left.
    """
    stored = await runner.get_node(ns, L_SOURCE_VERSION, version) or {}
    changes = {
        **(
            {}
            if fingerprint in (None, stored.get("extraction_fingerprint"))
            else {"extraction_fingerprint": fingerprint}
        ),
        **({"incomplete": None} if stored.get("incomplete") and not incomplete else {}),
    }
    if stored and changes:
        await runner.upsert_node(ns, L_SOURCE_VERSION, version, {**stored, **changes})
    await runner.create_edge(
        ns,
        R_HAS_VERSION,
        L_SOURCE,
        _ids.source_node_id(source_id),
        L_SOURCE_VERSION,
        version,
        {"ns": ns, "id": child_edge_id(R_HAS_VERSION, version), "revision": 1},
    )
