from __future__ import annotations

from contextvars import ContextVar
from functools import wraps
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .models import InsertWarning

_WRITE_WARNINGS: ContextVar[list[InsertWarning] | None] = ContextVar("selfgraph_write_warnings", default=None)

_ACTIVE: ContextVar[dict[int, list[bool]] | None] = ContextVar("selfgraph_execution", default=None)


def _store_call(fn):
    """Scope one graph operation so its connection, once it has run a statement, is held until the operation ends."""

    @wraps(fn)
    async def run(self, *args, **kwargs):
        """Run the operation inside its store read scope, releasing the connection lease it took when it finishes."""
        store = getattr(self, "store", None) or self._c.store
        current = _ACTIVE.get()
        outer = current is None or id(store) not in current
        active = dict(current or {})
        box = active.setdefault(id(store), [False])
        token = _ACTIVE.set(active)
        try:
            return await fn(self, *args, **kwargs)
        finally:
            _ACTIVE.reset(token)
            if outer and box[0]:
                release = getattr(store, "_release_read", None)
                if release is not None:
                    release()

    return run
