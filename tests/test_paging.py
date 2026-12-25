from __future__ import annotations

import asyncio

import pytest

from selfgraph import _ops


def _lister(total: int, calls: list[tuple[int, int]], server_cap: int | None = None):
    async def fetch(*, skip: int, limit: int) -> list[int]:
        calls.append((skip, limit))
        return list(range(total))[skip : skip + min(limit, server_cap or limit)]

    return fetch


def test_a_long_read_takes_a_few_growing_pages():
    calls: list[tuple[int, int]] = []
    assert asyncio.run(_ops._paged(_lister(51_000, calls))) == list(range(51_000))
    assert [limit for _, limit in calls] == [500, 1000, 2000, 4000, *[8000] * 7]


@pytest.mark.parametrize("server_cap", [None, 1200, 5000])
def test_growing_pages_read_every_row_under_a_server_row_cap(server_cap: int | None):
    for total in (0, 499, 500, 501, 1500, 1501):
        assert asyncio.run(_ops._paged(_lister(total, [], server_cap))) == list(range(total))
    calls: list[tuple[int, int]] = []
    assert asyncio.run(_ops._paged(_lister(12_345, calls, server_cap))) == list(range(12_345))
    assert len(calls) <= 12


def test_paged_stops_at_its_cap():
    calls: list[tuple[int, int]] = []
    assert len(asyncio.run(_ops._paged(_lister(9000, calls), cap=600))) >= 600
    assert calls == [(0, 500), (500, 1000)]
