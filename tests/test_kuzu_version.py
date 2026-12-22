import asyncio
import os

import pytest

from selfgraph import KuzuStore
from selfgraph.errors import HINTS, StoreError
from selfgraph.stores.kuzu import _check_kuzu_version

kuzu = pytest.importorskip("kuzu")


@pytest.mark.parametrize("version", ["0.11.2", "0.6.1", "0.11.2.dev5", "0.11.2-dev.29", "0.11", "0.10.99", "0.0.4"])
def test_a_kuzu_older_than_0_11_3_is_refused_with_the_upgrade_command(version):
    with pytest.raises(StoreError) as raised:
        _check_kuzu_version(version)
    assert raised.value.code == "outdated_package"
    assert raised.value.field is None
    assert raised.value.hint == HINTS["outdated_package"]
    assert str(raised.value) == f'KuzuStore needs kuzu 0.11.3 or later, found {version}; pip install "kuzu>=0.11.3"'


@pytest.mark.parametrize(
    "version",
    [
        "0.11.3",
        "0.11.3.dev52",
        "0.11.3-dev.52",
        "0.11.3rc1",
        "0.11.4",
        "0.11.10",
        "0.12.0",
        "1.0",
        "1.0.0",
        None,
        "",
        "unknown",
        11,
    ],
)
def test_kuzu_0_11_3_or_later_and_an_unreadable_version_are_accepted(version):
    _check_kuzu_version(version)


def test_a_kuzu_store_refuses_an_old_kuzu_before_it_creates_the_database(monkeypatch, tmp_path):
    monkeypatch.setattr(kuzu, "__version__", "0.11.2")
    path = tmp_path / "old" / "graph.kuzu"
    with pytest.raises(StoreError) as raised:
        KuzuStore(str(path))
    assert raised.value.code == "outdated_package"
    assert "found 0.11.2" in str(raised.value)
    assert not os.path.exists(path.parent)


def _no_version(name):
    """Stand in for a kuzu module __getattr__ that knows no version attribute.

    @param name (str): the attribute name.
    @return (None): never; raises AttributeError.
    """
    raise AttributeError(name)


def _broken_version(name):
    """Stand in for a kuzu module __getattr__ whose native version call fails.

    @param name (str): the attribute name.
    @return (None): never; raises RuntimeError.
    """
    raise RuntimeError(f"native {name} failed")


@pytest.mark.parametrize("getattr_", [_no_version, _broken_version])
def test_a_kuzu_store_opens_when_kuzu_cannot_report_its_version(monkeypatch, tmp_path, getattr_):
    monkeypatch.setattr(kuzu, "__getattr__", getattr_)
    store = KuzuStore(str(tmp_path / "graph.kuzu"))
    asyncio.run(store.close())
