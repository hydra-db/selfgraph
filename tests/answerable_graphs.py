from helpers import run

from selfgraph import Schema

_NAMES = [
    "Ann Lee",
    "ÀNN LEE",
    "New York Times",
    "Bank of America",
    "Café Noir",
    "Data Pipelines",
    "Won't Stop",
    "Ann's Bakery",
    "The Who",
    "C",
    "X Corp",
    "Acme",
    "Bob",
    "Cafes",
    "York",
    "Lee",
]
_TYPES = ["Person", "Company", "City", "DataSource"]
_RELATIONS = ["WORKS_AT", "LIVES_IN", "KNOWS", "OWNS"]
_WORDS = [
    *(w for n in _NAMES for w in n.split()),
    "people",
    "companies",
    "cities",
    "data sources",
    "works",
    "lives",
    "knows",
    "owner",
    "salary",
    "founded",
    "role",
    "since",
    "the",
    "of",
    "where",
    "who",
    "in",
    "2021",
    "March",
    "3rd",
    "zorp",
    "employers",
    "funds",
    "Fan",
    "3",
    "7",
    "backups",
    "nightly",
    "signs",
    "reports",
    "manager",
    "company",
    "analysis",
]
_VALUES = ["Café manager, companies", "won't report", "zorp\nanalyses 2021", 'York "signs" nightly', "３ funds"]
_TEXTS = ["Backups run nightly at Acme.", "Ann Lee signs the reports.", "Bob funds the Café Noir."]
_SCHEMA = Schema.model_validate(
    {
        "entities": [
            {"name": "Person", "synonyms": ["employee"]},
            {"name": "Company", "synonyms": ["employer"], "definitions": [{"name": "zorp", "expression": "x"}]},
        ],
        "relations": [{"type": "WORKS_AT", "synonyms": ["employed by"]}, {"type": "FUNDS"}],
    }
)


def fill_graph(rng, open_graph):
    g = open_graph(_SCHEMA if rng.random() < 0.5 else None)
    ents = []
    for i in range(rng.randint(8, 30)):
        ent = {"name": f"{rng.choice(_NAMES)} {i}" if rng.random() < 0.3 else rng.choice(_NAMES)}
        ent["type"] = rng.choice(_TYPES)
        if rng.random() < 0.3:
            ent["aliases"] = rng.sample(_NAMES, rng.randint(1, 2))
        if rng.random() < 0.3:
            ent["properties"] = {rng.choice(["salary", "founded_year", "headcount"]): rng.choice([1, *_VALUES])}
        ents.append(ent)
    run(g.insert.facts({"entities": ents}))
    ids = [e.id for e in run(g.entities.list(limit=1000)).items]
    hub = rng.choice(ids)
    rels = []
    for _ in range(rng.randint(5, 60)):
        a, b = rng.choice(ids), rng.choice([*ids, "person:ghost", "company:nowhere"])
        rel = {"from_entity": a, "type": rng.choice(_RELATIONS), "to_entity": b}
        if rng.random() < 0.3:
            rel["properties"] = {rng.choice(["since", "role"]): "x"}
        rels.append(rel)
    if rng.random() < 0.5:
        fans = [{"name": f"Fan {i}", "type": "Person"} for i in range(55)]
        rels += [{"from_entity": hub, "type": "KNOWS", "to_entity": f"person:fan-{i}"} for i in range(55)]
        run(g.insert.facts({"entities": fans}))
    run(g.insert.facts({"relations": rels}, placeholders=True))
    for i, text in enumerate(rng.sample(_TEXTS, rng.randint(0, 3))):
        run(g.insert.text(text, source_id=f"t{i}", facts={"entities": [], "relations": []}))
    if rng.random() < 0.3:
        run(g.relations.delete(rng.choice(run(g.relations.list(limit=1000)).items).id))
    return g


def answer_reports(g, rng):
    out = []
    for _ in range(40):
        words = rng.sample(_WORDS, rng.randint(1, 6))
        if rng.random() < 0.2:
            words += [f"Fan {rng.randint(0, 9)}", rng.choice(_NAMES), f"Fan {rng.randint(0, 9)}"]
        terms = rng.sample([*_NAMES, *_WORDS], rng.randint(1, 3)) if rng.random() < 0.25 else None
        depth = rng.randint(1, 3)
        out.append(run(g.check_answerable(" ".join(words) + "?", terms=terms, depth=depth)).model_dump())
    return out
