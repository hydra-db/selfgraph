from __future__ import annotations

from datetime import date
from functools import partial

from typing_extensions import Unpack

from .. import _ops
from .._serde import now
from ..models import Page, SourceDiff, SourceInfo, SourceRetireResult, _NoOptions, check_options
from ._common import DEFAULT_PAGE_LIMIT, Resource
from .maintenance import _require_not_future

__all__ = ["Sources"]


class Sources(Resource):
    async def list(
        self, *, cursor: str | None = None, limit: int = DEFAULT_PAGE_LIMIT, **options: Unpack[_NoOptions]
    ) -> Page[SourceInfo]:
        """List the stored sources in id order, with their versions and counts of what each backs.

        @param cursor (str | None): the cursor from a previous page, or None to start.
        @param limit (int): the page size.
        @return (Page[SourceInfo]): the sources.
        """
        check_options("sources.list", options, ["cursor", "limit"])
        return await self._page(_ops.list_sources, cursor=cursor, limit=limit, by_id="source")

    async def get(self, source_id: str, **options: Unpack[_NoOptions]) -> SourceInfo | None:
        """Look up a stored source by its id.

        @param source_id (str): the source id.
        @return (SourceInfo | None): the source, or None when the namespace never stored it.
        """
        check_options("sources.get", options, [])
        _ops._require_text("source_id", source_id)
        return await _ops.get_source(await self._c._reader(), self._c.namespace, source_id)

    async def retire(
        self, source_id: str, *, at: date | str | None = None, **options: Unpack[_NoOptions]
    ) -> SourceRetireResult:
        """Retire a source as sync retires a removed file: what only it states stops counting, history is kept.

        @param source_id (str): the source id.
        @param at (date | str | None): when the source stopped stating its facts, default now.
        @return (SourceRetireResult): the retired relations and one warning per retired fact; empty when the source
            was retired before.
        """
        check_options("sources.retire", options, ["at"])
        _ops._require_text("source_id", source_id)
        known = now()
        when = _ops.parse_time(at, "at") or known
        _require_not_future("at", when, "retire a source at")
        mode, caps = self._c._contradiction_for(None, self._c._schema)
        settle = caps if mode in ("supersede", "llm") else None
        op = partial(_ops.retire_source, ns=self._c.namespace, source_id=source_id, at=when, known=known, caps=settle)
        removed = await self._c._in_tx(op)
        if removed is None:
            return SourceRetireResult(source_id=source_id)
        retired, notes = removed
        warnings = [w.model_copy(update={"source_id": source_id}) for w in notes]
        return SourceRetireResult(source_id=source_id, source_diff=SourceDiff(retired=retired), warnings=warnings)
