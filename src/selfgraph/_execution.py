from __future__ import annotations

from contextvars import ContextVar
from functools import wraps

_ACTIVE: ContextVar[dict[int, list[bool]] | None] = ContextVar("selfgraph_execution", default=None)


def _store_call(fn):
    """Keep the store connection alive for one complete graph operation."""

    @wraps(fn)
    async def run(self, *args, **kwargs):
        """Run the operation with its store marked active until completion."""
        active = dict(_ACTIVE.get() or {})
        active.setdefault(id(self.store), [False])
        token = _ACTIVE.set(active)
        try:
            return await fn(self, *args, **kwargs)
        finally:
            _ACTIVE.reset(token)

    return run
