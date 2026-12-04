import pytest

import selfgraph

SAMPLES = {
    "RelationType": {"type": "KNOWS", "from": {"types": ["Person"]}},
    "Schema": {"entities": [{"name": "Person"}], "relations": [{"type": "KNOWS", "from": {"types": ["Person"]}}]},
}
INPUT_MODELS = [selfgraph.RelationType, selfgraph.Schema]


@pytest.mark.parametrize("model", INPUT_MODELS, ids=lambda model: model.__name__)
def test_exported_input_roundtrip(model):
    original = model.model_validate(SAMPLES[model.__name__])
    restored = model.model_validate(original.model_dump())
    assert restored == original
    assert restored.model_dump(by_alias=True) == original.model_dump(by_alias=True)
    if model is selfgraph.RelationType:
        assert "from" in restored.model_dump(by_alias=True)
        assert "from_" not in restored.model_dump(by_alias=True)
