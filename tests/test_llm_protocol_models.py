import asyncio

import pytest

import selfgraph
from selfgraph import (
    DecisionOut,
    DecisionsOut,
    EntitiesOut,
    EntityOut,
    LLMExtractor,
    ParsedDocument,
    PreferenceOut,
    PreferencesOut,
    RelationOut,
    RelationsOut,
    SameEntity,
    StepOut,
    Verdict,
)
from selfgraph.extraction.extractor import _EntitiesOut, _RelationsOut


def test_public_protocol_models_are_exported_and_keep_legacy_import_identity():
    for model in (
        DecisionOut,
        DecisionsOut,
        EntitiesOut,
        EntityOut,
        PreferenceOut,
        PreferencesOut,
        RelationOut,
        RelationsOut,
        SameEntity,
        StepOut,
        Verdict,
    ):
        assert model.__name__ in selfgraph.__all__
        assert any(getattr(selfgraph, name) is model for name in selfgraph.__all__)
    assert EntitiesOut is _EntitiesOut
    assert RelationsOut is _RelationsOut
    assert SameEntity(same=True).same is True
    assert Verdict(retired=[1]).retired == [1]


@pytest.mark.parametrize("legacy", [False, True])
def test_custom_client_extracts_all_passes_with_public_models_and_endpoint_aliases(legacy):
    link = (
        {"from_name": "Ann", "type": "WORKS_AT", "to_name": "Acme"}
        if legacy
        else {"from_entity": "Ann", "type": "WORKS_AT", "to_entity": "Acme"}
    )
    preference = (
        {"subject_name": "Ann", "value_name": "Tea", "about_name": "Acme"}
        if legacy
        else {"subject_entity": "Ann", "value_entity": "Tea", "about_entity": "Acme"}
    )
    decision = (
        {"actor_name": "Ann", "outcome_name": "Tea", "alternative_names": ["Acme"]}
        if legacy
        else {"actor_entity": "Ann", "outcome_entity": "Tea", "alternative_entities": ["Acme"]}
    )
    replies = {
        EntitiesOut: {
            "entities": [{"type": t, "name": n} for t, n in (("Person", "Ann"), ("Company", "Acme"), ("Drink", "Tea"))]
        },
        RelationsOut: {"relations": [link]},
        PreferencesOut: {"preferences": [{**preference, "key": "drink"}]},
        DecisionsOut: {"decisions": [{**decision, "title": "Choose tea", "steps": [link]}]},
    }

    class Client:
        async def generate(self, *, system, user, output):
            assert isinstance(system, str) and isinstance(user, str)
            return output.model_validate(replies[output])

    facts = asyncio.run(
        LLMExtractor(Client()).extract(ParsedDocument(text="Ann works at Acme.", media_type="text/plain"))
    )
    relation = facts.relations[0]
    assert (relation.from_entity, relation.to_entity) == ("person:ann", "company:acme")
    pref = facts.preferences[0]
    assert (pref.subject_entity, pref.value_entity, pref.about_entity) == ("person:ann", "drink:tea", "company:acme")
    dec = facts.decisions[0]
    assert (dec.actor_entity, dec.outcome_entity, dec.alternative_entities) == (
        "person:ann",
        "drink:tea",
        ["company:acme"],
    )
    assert dec.steps


def test_protocol_schemas_use_canonical_fields_and_prefer_them_to_legacy_aliases():
    item = RelationOut(from_entity="Ann", from_name="Wrong", type="KNOWS", to_entity="Bob", to_name="Wrong")
    assert (item.from_entity, item.to_entity, item.from_name, item.to_name) == ("Ann", "Bob", "Ann", "Bob")
    assert item.model_dump()["from_entity"] == "Ann"
    for model, fields in (
        (RelationOut, ["from_entity", "to_entity"]),
        (StepOut, ["from_entity", "to_entity"]),
        (PreferenceOut, ["subject_entity", "value_entity", "about_entity"]),
        (DecisionOut, ["actor_entity", "outcome_entity", "alternative_entities"]),
    ):
        assert set(fields) <= model.model_json_schema()["properties"].keys()
