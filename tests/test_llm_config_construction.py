import importlib.util
import os
import subprocess
import sys

import pytest

import selfgraph
from selfgraph import ExtractionError, LLMConfig, SelfGraph, SetupError, SQLiteStore, ValidationError, build_llm_client
from selfgraph.models import _KNOWN_PROVIDERS


def test_config_rejects_unknown_provider_before_building_a_client():
    with pytest.raises(ValidationError) as caught:
        LLMConfig(provider="nonesuch", model="m")
    assert (caught.value.code, caught.value.field) == ("invalid_setting", "provider")


def test_config_rejects_unknown_provider_without_optional_packages(monkeypatch):
    monkeypatch.setitem(sys.modules, "litellm", None)
    with pytest.raises(ValidationError) as caught:
        LLMConfig(provider="nonesuch", model="m")
    assert (caught.value.code, caught.value.field) == ("invalid_setting", "provider")


@pytest.mark.parametrize("package", ["instructor", "litellm"])
def test_missing_llm_package_is_a_setup_error_at_construction(monkeypatch, package):
    config = LLMConfig(provider=sorted(_KNOWN_PROVIDERS)[0], model="m")
    monkeypatch.setitem(sys.modules, package, None)
    for construct in (lambda: build_llm_client(config), lambda: SelfGraph(store=SQLiteStore(":memory:"), llm=config)):
        with pytest.raises(SetupError) as caught:
            construct()
        assert caught.value.code == "missing_package"
        assert not isinstance(caught.value, ExtractionError)
        assert caught.value.hint


_READ_ONLY = """
import sys
from selfgraph.cli import main

code = main(["--store", "sqlite", "--uri", sys.argv[1], "--llm-provider", "openai", "--llm-model", "gpt-4o-mini",
             "entity", "list"])
print(code, "litellm" in sys.modules, "instructor" in sys.modules)
"""


@pytest.mark.skipif(importlib.util.find_spec("litellm") is None, reason="litellm is not installed")
def test_a_read_only_command_with_an_llm_configured_does_not_import_litellm(tmp_path):
    src = os.path.dirname(os.path.dirname(os.path.abspath(selfgraph.__file__)))
    env = {**os.environ, "PYTHONPATH": src, "OPENAI_API_KEY": "sk-fake", "HOME": str(tmp_path)}
    args = [sys.executable, "-c", _READ_ONLY, str(tmp_path / "g.db")]
    proc = subprocess.run(args, capture_output=True, text=True, timeout=120, env=env)
    assert proc.stdout.splitlines()[-1:] == ["0 False False"], proc.stderr[-2000:]


def test_routed_providers_are_litellm_providers():
    from selfgraph.llm.base import _ROUTED_PROVIDERS

    litellm = pytest.importorskip("litellm")
    assert {str(getattr(p, "value", p)) for p in litellm.provider_list} >= _ROUTED_PROVIDERS
