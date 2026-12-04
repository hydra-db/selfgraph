import pytest

import selfgraph
from selfgraph import (
    CertificationInput,
    DecisionTraceInput,
    Definition,
    EntityInput,
    EntityType,
    EvidenceInput,
    Extraction,
    ExtractionInstructions,
    ExtractionPrompts,
    LLMConfig,
    PreferenceInput,
    PromptTemplate,
    PropertySpec,
    RelationEndpoint,
    RelationInput,
    RelationType,
    Schema,
    TermMapping,
)
from selfgraph.models import InputModel

_PERSON = {"name": "Person"}
_RELATION_TYPE = {"type": "KNOWS", "from": {"types": ["Person"], "max_count": 2}}
_EVIDENCE = {"source_id": "source", "quote": "Alice knows Bob."}
_CERTIFICATION = {"by": "reviewer", "at": "2026-01-01"}
_RELATION = {
    "from_entity": "person:alice",
    "type": "KNOWS",
    "to_entity": "person:bob",
    "evidence": [_EVIDENCE],
    "certifications": [_CERTIFICATION],
}
_PROMPT = {"system": "Extract named people.", "user": "{text}", "version": "1"}


_INPUTS = {
    CertificationInput: _CERTIFICATION,
    DecisionTraceInput: {"title": "Use SelfGraph", "steps": ["relation:knows"]},
    Definition: {"name": "Contact", "expression": "A person you know"},
    EntityInput: {"type": "Person", "name": "Alice"},
    EntityType: _PERSON,
    EvidenceInput: _EVIDENCE,
    Extraction: {"relations": [_RELATION]},
    ExtractionInstructions: {"entities": "Include named people."},
    ExtractionPrompts: {"entities": _PROMPT},
    LLMConfig: {"provider": "openai", "model": "gpt-4o-mini"},
    PreferenceInput: {"subject_entity": "person:alice", "key": "friend", "value_entity": "person:bob"},
    PromptTemplate: _PROMPT,
    PropertySpec: {"name": "active", "type": "boolean"},
    RelationEndpoint: _RELATION_TYPE["from"],
    RelationInput: _RELATION,
    RelationType: _RELATION_TYPE,
    Schema: {"entities": [_PERSON], "relations": [_RELATION_TYPE]},
    TermMapping: {"table": "contacts", "column": "name"},
}


@pytest.mark.parametrize("mode", ["python", "json"])
def test_input_model_accepts_its_default_dump(mode):
    exports = [vars(selfgraph).get(name) for name in selfgraph.__all__]
    assert set(_INPUTS) == {model for model in exports if isinstance(model, type) and issubclass(model, InputModel)}
    for model_type, payload in _INPUTS.items():
        model = model_type.model_validate(payload)
        assert model_type.model_validate(model.model_dump(mode=mode)) == model, model_type.__name__
