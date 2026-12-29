"""Inverted lookups over a namespace's seed index, so a search scores only the entries that can match.

retrieval._index_scores used to walk every seeding document per query: a type check, a stem lookup per query
term and a substring test per query term. These tables, built once per seed index and dropped with it, give the
same candidates directly. The tables ride on the seed index itself (a SeedEntries list), so every graph and
namespace keeps its own and they are dropped with it:

  postings: stem -> indices of the entries holding it
  names:    folded whole name -> indices
  blob:     every folded text joined with NUL, with start offsets, so a term's substring hits come from str.find,
            one jump per matching entry; each term's hits are kept for later queries, up to a fixed budget

Scores still come from retrieval's own functions in the same order, so the result is unchanged.
"""

from __future__ import annotations

from array import array
from bisect import bisect_right
from collections.abc import Callable
from typing import Any

from .models import Entity

_GREP_CACHE_MAX = 10_000_000


class TypeKeep:
    """A keep filter that accepts an entity by its type alone, so a scan can decide it once per type.

    @param key (Callable[[str], str]): maps an entity type to its comparison key.
    @param wanted (set[str]): the accepted keys.
    """

    __slots__ = ("key", "wanted")

    def __init__(self, key: Callable[[str], str], wanted: set[str]) -> None:
        self.key, self.wanted = key, wanted

    def __call__(self, entity: Entity) -> bool:
        return self.key(entity.type) in self.wanted


class SeedTables:
    """The lookups for one seed index (a list of (Entity, folded, length, counts, name, history) entries).

    Substring hits are cached per term up to _GREP_CACHE_MAX indices in total. The tables hold no reference to the
    entries, so storing them on the entries list makes no reference cycle.
    """

    def __init__(self, entries: list) -> None:
        self.postings: dict[str, list[int]] = {}
        self.names: dict[str, list[int]] = {}
        self.starts: list[int] = []
        self.lengths: list[int] = []
        self.type_idx: list[int] = []
        self.type_reps: list[Any] = []
        types: dict[str, int] = {}
        pos = 0
        for i, (entity, folded, length, counts, name, *_) in enumerate(entries):
            ti = types.setdefault(entity.type, len(types))
            if ti == len(self.type_reps):
                self.type_reps.append(entity)
            self.type_idx.append(ti)
            for t in counts:
                self.postings.setdefault(t, []).append(i)
            self.names.setdefault(name, []).append(i)
            self.starts.append(pos)
            self.lengths.append(length)
            pos += len(folded) + 1
        self.blob = "\x00".join(e[1] for e in entries)
        self.type_n = [0] * len(self.type_reps)
        self.type_total = [0] * len(self.type_reps)
        for ti, ln in zip(self.type_idx, self.lengths, strict=True):
            self.type_n[ti] += 1
            self.type_total[ti] += ln
        self.divisors: list[float | None] = [None] * len(entries)
        self._grep: dict[str, array] = {}
        self._grep_size = 0

    @staticmethod
    def usable(entries: list) -> bool:
        """NUL separates documents in the blob, so a document holding one would let a match span two entries."""
        return not any("\x00" in e[1] for e in entries)

    def kept(self, keep: Callable[[Any], bool] | None, entries: list) -> tuple[list[bool] | None, int, int]:
        """Which entries keep accepts, and the corpus size and total length over them.

        @param keep (Callable | None): the filter, or None for all.
        @param entries (list): the seed index these tables were built from.

        @return (tuple): (a flag per entry or None for all, document count, total length).
        """
        if keep is None:
            return None, len(self.lengths), sum(self.lengths)
        if isinstance(keep, TypeKeep):
            ok = [keep(r) for r in self.type_reps]
            flags = [ok[ti] for ti in self.type_idx]
            n = sum(c for c, y in zip(self.type_n, ok, strict=True) if y)
            total = sum(c for c, y in zip(self.type_total, ok, strict=True) if y)
            return flags, n, total
        flags = [bool(keep(e[0])) for e in entries]
        return flags, sum(flags), sum(ln for ln, f in zip(self.lengths, flags, strict=True) if f)

    def grep_hits(self, term: str) -> array:
        """The sorted indices of the entries whose folded text contains term."""
        held = self._grep.get(term)
        if held is not None:
            return held
        blob, starts, n, out = self.blob, self.starts, len(self.starts), []
        p = blob.find(term)
        while p != -1:
            i = bisect_right(starts, p) - 1
            out.append(i)
            p = blob.find(term, starts[i + 1] if i + 1 < n else len(blob))
        hits = array("i", out)
        if self._grep_size + len(hits) <= _GREP_CACHE_MAX:
            self._grep[term] = hits
            self._grep_size += len(hits)
        return hits


class SeedEntries(list):
    """A namespace's seed index, carrying its lookup tables once built so they live and die with it."""

    __slots__ = ("seed_tables",)


def tables(entries: list) -> SeedTables | None:
    """The tables for this seed index, built on first use; None when the entries cannot use them.

    A SeedEntries keeps what was built (False when unusable), so a process that searches several graphs or
    namespaces in turn builds each index's tables once. A plain list gets fresh tables on every call.
    """
    held = getattr(entries, "seed_tables", None)
    if held is not None:
        return held or None
    built = SeedTables(entries) if SeedTables.usable(entries) else False
    if isinstance(entries, SeedEntries):
        entries.seed_tables = built
    return built or None
