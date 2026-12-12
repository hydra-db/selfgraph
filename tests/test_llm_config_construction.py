import sys

import pytest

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
