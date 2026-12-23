from helpers import utc

from selfgraph import DefaultResolver, Entity, EntityInput, entity_id

AT = utc(2024)

SEPARATE = [
    ("Person", "John Smith", ["John"], "John Carter", ["John"]),
    ("Person", "Barack Obama", ["Obama"], "Michelle Obama", ["Obama"]),
    ("Organization", "Global Ventures", ["Global"], "Global Foods", ["Global"]),
    ("Organization", "Apple", ["AI"], "Anthropic", ["AI"]),
    ("Organization", "Acme Holdings", ["Inc"], "Zenith Labs", ["Inc"]),
    ("Organization", "Acme Ltd", ["2024"], "Zenith Labs", ["2024"]),
    ("Organization", "Acme", ["Corp"], "Zenith", ["corp"]),
    ("Person", "Adam Smith", ["Mr. Smith"], "Will Smith", ["Mr. Smith"]),
    ("Person", "Adam Smith", ["Dr. Smith"], "Will Smith", ["Dr. Smith"]),
    ("Organization", "United States", ["US"], "U.S. Steel", ["US"]),
    ("Organization", "American Airlines", ["AA"], "Alcoholics Anonymous", ["AA"]),
    ("Organization", "Associated Press", ["AP"], "Advanced Placement", ["AP"]),
    ("Person", "John Smith", ["John"], "John Carter", ["John."]),
    ("Person", "John Smith", ["John"], "Jon Carter", ["Jon"]),
    ("Person", "Barack Obama", ["Obama"], "Michelle Obama", ["Obama."]),
    ("Organization", "Global Ventures", ["Global"], "Global Foods", ["Global."]),
]

MERGE = [
    ("Person", "Barack Obama", ["President Obama"], "Barack H. Obama", ["President Obama"]),
    ("Person", "Barack Obama", ["Obama"], "Barack H. Obama", ["Obama"]),
    ("Organization", "International Business Machines", ["IBM"], "IBM Corp", ["IBM"]),
    ("Organization", "Acme", ["Big Acme"], "Zenith", ["Big Acme"]),
    ("Person", "Obama", [], "Barack Obama", ["Obama"]),
    ("Person", "Robert", ["Bob"], "Bob", []),
    ("Location", "United States", ["US"], "United States of America", ["US"]),
    ("Organization", "United Nations", ["UN"], "U.N.", ["UN"]),
]


def _entity(type_: str, name: str, aliases: list[str]) -> Entity:
    return Entity(id=entity_id(type_, name), type=type_, name=name, aliases=aliases, created_at=AT, updated_at=AT)


def _scored(row, fuzzy: bool = False):
    type_, name, aliases, other, other_aliases = row
    resolver = DefaultResolver(fuzzy=fuzzy)
    forward = resolver.score(EntityInput(type=type_, name=name, aliases=aliases), _entity(type_, other, other_aliases))
    reverse = resolver.score(EntityInput(type=type_, name=other, aliases=other_aliases), _entity(type_, name, aliases))
    return forward, reverse


def test_1501_a_shared_generic_alias_does_not_merge_differently_named_entities():
    for row in SEPARATE:
        assert _scored(row) == (None, None), row
        assert _scored(row, fuzzy=True) == (None, None), row


def test_1501_a_shared_alias_that_is_specific_to_both_names_still_merges():
    for row in MERGE:
        forward, reverse = _scored(row)
        assert forward is not None and forward[1] == "alias", row
        assert reverse is not None, row
    assert all(_scored(row) == (None, None) for row in SEPARATE)
