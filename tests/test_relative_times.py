import itertools
from datetime import datetime, timedelta, timezone

import pytest
from helpers import fresh_graph, run

import selfgraph.client as client_module
from selfgraph import ValidationError, _ops
from selfgraph._ops import parse_as_of, parse_time

AT = datetime(2026, 1, 15, 12, 0, tzinfo=timezone.utc)
REJECTED = [
    "0d",
    "00m",
    "-1d",
    "+1d",
    "7 d",
    " 7d",
    "7d ",
    "7D",
    "7M",
    "7mo",
    "1y",
    "1.5d",
    "7",
    "d",
    "7d\n",
    "٧d",
    "202",
    "2021Z",
    "2021-06T09",
    "2021-13",
    "0000",
]


def stepping_clock(monkeypatch):
    """Make each read of the clock an hour later than the last, so two reads in one call would disagree.

    @param monkeypatch (pytest.MonkeyPatch): the fixture that patches the clock.
    @return (None): nothing; the clock starts at AT.
    """
    ticks = (AT + timedelta(hours=n) for n in itertools.count())
    for module in (client_module, _ops):
        monkeypatch.setattr(module, "now", lambda: next(ticks))


def test_each_unit_counts_back_from_the_given_now():
    assert parse_time("90m", "since", AT) == AT - timedelta(minutes=90)
    assert parse_time("2h", "since", AT) == AT - timedelta(hours=2)
    assert parse_time("7d", "since", AT) == AT - timedelta(days=7)
    assert parse_time("1w", "since", AT) == AT - timedelta(weeks=1)
    assert parse_time("007d", "since", AT) == AT - timedelta(days=7)
    before = datetime.now(timezone.utc)
    got = parse_time("1h", "as_of")
    assert before - timedelta(hours=1) <= got <= datetime.now(timezone.utc) - timedelta(hours=1)
    assert got.tzinfo is not None


def test_a_count_before_year_one_is_out_of_range():
    for text in ("520000w", "9" * 5000 + "m"):
        with pytest.raises(ValidationError, match="^since is outside the representable datetime range$"):
            parse_time(text, "since", AT)
    assert parse_time("100000w", "since", AT).year == 109


def test_one_call_reads_since_and_until_against_one_now(monkeypatch):
    g = fresh_graph("relative")
    stepping_clock(monkeypatch)
    d = run(g.diff("7d", "1d"))
    assert (d.since, d.until) == (AT - timedelta(days=7), AT - timedelta(days=1))
    stepping_clock(monkeypatch)
    d = run(g.diff("1h"))
    assert (d.since, d.until) == (AT - timedelta(hours=1), AT)
    stepping_clock(monkeypatch)
    want = _ops.AsOf(AT - timedelta(days=1), AT - timedelta(days=2), scheduled=None)
    assert parse_as_of("1d", "2d") == want
