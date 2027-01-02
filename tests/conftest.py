from __future__ import annotations

import os

import pytest
from helpers import OPEN_STORES, run

from selfgraph._answer import AGENTS

os.environ["DO_NOT_TRACK"] = "1"


@pytest.fixture(autouse=True)
def close_stores():
    """Close every store a test opened, so a server never holds one connection pool per finished test.

    @return (Iterator[None]): control to the test.
    """
    yield
    while OPEN_STORES:
        run(OPEN_STORES.pop().close())


@pytest.fixture(autouse=True)
def plain_output(monkeypatch):
    """Clear what changes how the CLI prints, so a test gives the same result in any shell; one that needs it sets it.

    @param monkeypatch (MonkeyPatch): pytest's monkeypatch.
    @return (None): nothing.
    """
    for name in (*AGENTS, "SELFGRAPH_OUTPUT", "SELFGRAPH_MOTION", "NO_COLOR", "FORCE_COLOR", "COLORTERM"):
        monkeypatch.delenv(name, raising=False)


@pytest.fixture(autouse=True)
def throwaway_home(tmp_path_factory, monkeypatch):
    """Point HOME and USERPROFILE at an empty folder, so no test touches the real home on any OS.

    @param tmp_path_factory (TempPathFactory): pytest's temporary directory factory.
    @param monkeypatch (MonkeyPatch): pytest's monkeypatch.
    @return (None): nothing.
    """
    home = str(tmp_path_factory.mktemp("home"))
    monkeypatch.setenv("HOME", home)
    monkeypatch.setenv("USERPROFILE", home)
