from __future__ import annotations

import hashlib
import json
import secrets
from collections.abc import Callable, Mapping, Sequence
from importlib import metadata
from importlib.util import find_spec
from typing import TYPE_CHECKING

from .. import _ops
from .._serde import L_CODE_INDEX
from ..errors import ValidationError
from ..models import CodeIndexResult, CodeLimits, CodeTotals
from ..protocols import GraphPrimitives
from ._files import Walk
from ._languages import DATA, LANGUAGES
from ._parse import available as default_available

if TYPE_CHECKING:
    from ..client import SelfGraph

__all__ = ["check_cache", "grammar_versions", "index_hash", "save_cache", "sdk_version"]
_STATE_VERSION, _CHUNK_CHARS = "v1", 32_768


def sdk_version() -> str:
    """Return installed SDK version. @return (str): version."""
    from .. import __version__

    return __version__


def _pkg_ver(package: str, module: str) -> str:
    """Read a package version. @param package (str): dist. @param module (str): module. @return (str): version."""
    try:
        return metadata.version(package)
    except metadata.PackageNotFoundError:
        return "present" if find_spec(module) is not None else ""


def grammar_versions(check: Callable[[str], bool] = default_available) -> list[tuple[str, str]]:
    """Fingerprint grammars. @param check (Callable[[str], bool]): check. @return (list[tuple[str, str]]): versions."""
    custom, rt = check is not default_available, DATA["runtime"]["pypi"]
    out: list[tuple[str, str]] = [("_runtime", _pkg_ver(rt, rt.replace("-", "_")))]
    for lid in sorted(LANGUAGES):
        if (spec := LANGUAGES[lid]["grammar"]) is not None:
            v = _pkg_ver(spec["pypi"], spec["module"])
            out.append((lid, (v or "present") if (custom and check(lid)) else ("" if custom else v)))
    return out


def index_hash(
    meta: Mapping[str, object],
    found: Walk,
    commits: Sequence[tuple[str, frozenset[str], frozenset[str]] | None],
    check: Callable[[str], bool] = default_available,
) -> str:
    """Hash code.index inputs.
    @param meta (Mapping[str, object]): metadata. @param found (Walk): walk.
    @param commits (Sequence): git. @param check (Callable[[str], bool]): availability. @return (str): hex SHA-256."""
    by_root: dict[int, list[str]] = {}
    for s in found.files:
        by_root.setdefault(s.root, []).append(s.path)
    envelope = {
        "v": _STATE_VERSION,
        "sdk": "python",
        "version": sdk_version(),
        "grammars": [list(p) for p in grammar_versions(check)],
        **meta,
        "rules": [[r.base, r.negate, r.dir_only, r.raw] for r in found.rules],
        "ignored": found.ignored,
        "skipped": [[s.path, s.reason, s.message] for s in found.skipped],
        "notices": [[n.path, n.line, n.code, n.message] for n in found.notices],
        "commits": [
            None if c is None else [c[0], [p in c[1] for p in by_root.get(i, ())], sorted(c[2])]
            for i, c in enumerate(commits)
        ],
    }
    hasher = hashlib.sha256(json.dumps(envelope, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
    hasher.update(f"\0{len(found.files)}\0".encode("ascii"))
    for s in found.files:
        for part in (str(s.root), s.path, s.source_id, s.language, "1" if s.context else "0", s.text):
            raw = part.encode("utf-8")
            hasher.update(f"{len(raw)}:".encode("ascii") + raw)
    return hasher.hexdigest()


async def _read_state(
    reader: GraphPrimitives, ns: str, expected_hash: str, generation: str | None
) -> CodeIndexResult | None:
    """Read cached state when hash and generation match.
    @param reader (GraphPrimitives): reader. @param ns (str): ns. @param expected_hash (str): digest.
    @param generation (str | None): generation. @return (CodeIndexResult | None): cached result."""
    node = await reader.get_node(ns, L_CODE_INDEX, L_CODE_INDEX)
    if node is None or node.get("hash") != expected_hash or node.get("generation") != (generation or ""):
        return None
    chunks = node.get("chunks", 0)
    if type(chunks) is not int or chunks < 0:
        return None
    raw = node.get("payload")
    if chunks > 0:
        pub = node.get("pub")
        if not isinstance(pub, str) or not pub:
            return None
        ids = [f"{L_CODE_INDEX}:{i}" for i in range(chunks)]
        rows = await _ops._nodes_by_id(reader, ns, L_CODE_INDEX, ids)
        parts = [rows[cid].get("data") for cid in ids if cid in rows and rows[cid].get("pub") == pub]
        if len(parts) != chunks or not all(isinstance(p, str) for p in parts):
            return None
        raw = "".join(p for p in parts if isinstance(p, str))
    try:
        return CodeIndexResult.model_validate_json(raw) if isinstance(raw, str) else None
    except ValueError:
        return None


async def check_cache(
    client: SelfGraph,
    meta: Mapping[str, object],
    found: Walk,
    commits: Sequence[tuple[str, frozenset[str], frozenset[str]] | None],
    bounds: CodeLimits,
    check: Callable[[str], bool],
) -> tuple[str, str | None, CodeIndexResult | None]:
    """Return cached result when unchanged.
    @param client (SelfGraph): client. @param meta (Mapping[str, object]): meta. @param found (Walk): walk.
    @param commits (Sequence): git. @param bounds (CodeLimits): limits. @param check (Callable[[str], bool]): check.
    @return (tuple[str, str | None, CodeIndexResult | None]): digest, gen, hit."""
    if getattr(client.store, "seed_candidates", None) is not None:
        return "", None, None
    reader, schema = await client._reader(), client._schema
    skey = "" if schema is None else json.dumps(schema.model_dump(mode="json", by_alias=True), sort_keys=True)
    langs, cfgs = meta.get("languages"), meta.get("configs")
    norm = {
        **meta,
        "languages": sorted(set(langs)) if isinstance(langs, list) else None,
        "configs": [sorted(c.items()) for c in cfgs if isinstance(c, Mapping)] if isinstance(cfgs, list) else [],
        "schema": [skey, client._schema_mode],
    }
    digest = index_hash(norm, found, commits, check)
    gen = await _ops.write_generation(reader, client.namespace)
    hit = await _read_state(reader, client.namespace, digest, gen)
    if hit is not None:
        for k in ("entities", "relations"):
            b = getattr(bounds, k)
            if getattr(hit.totals, k) > b:
                raise ValidationError(f"code index exceeds {b} {k}; index a narrower folder or raise the {k} limit")
    return digest, gen, hit


async def save_cache(
    client: SelfGraph,
    token: tuple[str, str | None, bool, bool],
    counts: tuple[int, int],
    result: CodeIndexResult,
) -> None:
    """Persist unchanged result unless raced.
    @param client (SelfGraph): client. @param token (tuple[str, str | None, bool, bool]): digest, expected, ok, wrote.
    @param counts (tuple[int, int]): file and fact counts. @param result (CodeIndexResult): run result.
    @return (None): nothing."""
    digest, expected, continuous, wrote = token
    kept = [
        f.model_copy(update={"status": "unchanged", "source_diff": None}) for f in result.files if f.status != "removed"
    ]
    if not digest or not continuous or (not counts[0] and not wrote) or len(kept) != counts[1]:
        return
    reader, ns = await client._reader(), client.namespace
    if not wrote and await client._schema_pending(reader):
        return
    fmap = {"added": 0, "updated": 0, "unchanged": len(kept), "removed": 0}
    e, r = sum(f.entities for f in kept), sum(f.relations for f in kept)
    totals = CodeTotals(files=fmap, skipped=len(result.skipped), entities=e, relations=r, retired=0)
    warns = [w for w in result.warnings if w.code == "grammar_missing"]
    cached = result.model_copy(update={"files": kept, "warnings": warns, "totals": totals})
    raw = json.dumps(cached.model_dump(mode="json"), separators=(",", ":"), ensure_ascii=False)
    pieces = [] if len(raw) <= _CHUNK_CHARS else [raw[i : i + _CHUNK_CHARS] for i in range(0, len(raw), _CHUNK_CHARS)]
    pub = secrets.token_hex(16)

    async def save(tx: GraphPrimitives) -> None:
        """Write cache inside a transaction. @param tx (GraphPrimitives): tx."""
        if await _ops.write_generation(tx, ns) != expected:
            return
        k = L_CODE_INDEX
        previous = await tx.get_node(ns, k, k)
        prev = previous.get("chunks", 0) if isinstance(previous, dict) else 0
        old = prev if type(prev) is int and prev > 0 else 0
        if pieces:
            rows = [(f"{k}:{i}", {"id": f"{k}:{i}", "pub": pub, "data": p}) for i, p in enumerate(pieces)]
            await tx.upsert_nodes(ns, k, rows)
        doc: dict[str, object] = {"id": k, "hash": digest, "generation": expected or "", "pub": pub}
        doc.update(chunks=len(pieces), payload="" if pieces else raw)
        await tx.upsert_node(ns, k, k, doc)
        if old > len(pieces):
            await tx.delete_nodes(ns, k, [f"{k}:{i}" for i in range(len(pieces), old)])

    await client._in_tx(save, bump=False)
