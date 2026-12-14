import json
import random
import sqlite3

from helpers import run

from selfgraph import Schema, SelfGraph, SQLiteStore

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
]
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


def _graph(rng, path):
    g = SelfGraph(store=SQLiteStore(path), namespace="ans", schema=_SCHEMA if rng.random() < 0.5 else None)
    ents = []
    for i in range(rng.randint(8, 30)):
        ent = {"name": f"{rng.choice(_NAMES)} {i}" if rng.random() < 0.3 else rng.choice(_NAMES)}
        ent["type"] = rng.choice(_TYPES)
        if rng.random() < 0.3:
            ent["aliases"] = rng.sample(_NAMES, rng.randint(1, 2))
        if rng.random() < 0.3:
            ent["properties"] = {rng.choice(["salary", "founded_year", "headcount"]): 1}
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


def _reports(g, rng):
    out = []
    for _ in range(40):
        words = rng.sample(_WORDS, rng.randint(1, 6))
        if rng.random() < 0.2:
            words += [f"Fan {rng.randint(0, 9)}", rng.choice(_NAMES), f"Fan {rng.randint(0, 9)}"]
        terms = rng.sample([*_NAMES, *_WORDS], rng.randint(1, 3)) if rng.random() < 0.25 else None
        depth = rng.randint(1, 3)
        out.append(run(g.check_answerable(" ".join(words) + "?", terms=terms, depth=depth)).model_dump())
    return out


def test_sqlite_check_answerable_reads_the_index_for_the_full_scan_report(tmp_path):
    for trial in range(10):
        rng = random.Random(trial)
        g = _graph(rng, str(tmp_path / f"{trial}.sqlite"))
        indexed = _reports(g, random.Random(trial))
        g.store.answer_candidates = None
        assert indexed == _reports(g, random.Random(trial))
        del g.store.answer_candidates
        run(g.close())
        with sqlite3.connect(str(tmp_path / f"{trial}.sqlite")) as conn:
            conn.execute("DROP TABLE entity_terms")
        reopened = SelfGraph(store=SQLiteStore(str(tmp_path / f"{trial}.sqlite")), namespace="ans", schema=g.schema)
        assert _reports(reopened, random.Random(trial)) == indexed
        run(reopened.close())


def test_sqlite_check_answerable_reads_only_the_entities_a_term_names():
    store = SQLiteStore(":memory:")
    g = SelfGraph(store=store, namespace="ans")
    people = [{"name": f"Person {i}", "type": "Person"} for i in range(400)]
    knows = [
        {"from_entity": f"person:person-{i}", "type": "KNOWS", "to_entity": "company:acme"} for i in range(0, 400, 9)
    ]
    run(g.insert.facts({"entities": [*people, {"name": "Acme", "type": "Company"}], "relations": knows}))
    fetch = store._fetch
    rows: list[int] = []

    def counted(sql, params=()):
        out = fetch(sql, params)
        rows.append(len(out))
        return out

    store._fetch = counted
    missing = run(g.check_answerable("Where does Zorblax work?"))
    named = run(g.check_answerable("Does Person 9 know Acme?"))
    store._fetch = fetch
    assert sum(rows) < 160
    assert missing.verdict == "not_answerable"
    assert named.verdict == "answerable"
    run(g.close())


def _old_writer(path, name, *, drop=()):
    """Write to the nodes table as an SDK without the answer-key table does: add an entity, rename one, delete one.

    @param path (str): the database file.
    @param name (str): the name of the entity to add.
    @param drop (tuple[str, ...]): answer-key objects to drop first, as a file from before the triggers lacks them.
    @return (None): nothing.
    """
    with sqlite3.connect(path) as conn:
        for obj in drop:
            conn.execute(f"DROP {'TABLE' if obj.endswith('dirty') else 'TRIGGER'} IF EXISTS {obj}")
        ids = [r[0] for r in conn.execute("SELECT id FROM nodes WHERE label = 'Entity' ORDER BY id")]
        doc = json.loads(conn.execute("SELECT doc FROM nodes WHERE id = ?", (ids[0],)).fetchone()[0])
        new = {**doc, "id": f"person:{name.lower()}", "type": "Person", "name": name, "aliases": [f"{name} Jr"]}
        conn.execute(
            "INSERT INTO nodes(ns, id, label, doc) VALUES (?, ?, 'Entity', ?) "
            "ON CONFLICT(ns, id) DO UPDATE SET label = excluded.label, doc = excluded.doc",
            ("ans", new["id"], json.dumps(new)),
        )
        old = json.loads(conn.execute("SELECT doc FROM nodes WHERE id = ?", (ids[1],)).fetchone()[0])
        conn.execute("UPDATE nodes SET doc = ? WHERE id = ?", (json.dumps({**old, "name": f"{name}son"}), ids[1]))
        conn.execute("DELETE FROM nodes WHERE id = ?", (ids[0],))


def _same_as_full_scan(path, **opts):
    g = SelfGraph(store=SQLiteStore(path, **opts), namespace="ans")
    questions = [f"Who is {n}?" for n in ("Zorblax", "Zorblax Jr", "Zorblaxson", "Plimby", "Plimbyson", "Acme", "Bob")]
    indexed = [run(g.check_answerable(q)).model_dump() for q in questions]
    g.store.answer_candidates = None
    assert indexed == [run(g.check_answerable(q)).model_dump() for q in questions]
    run(g.close())
    return [r["verdict"] for r in indexed]


def test_sqlite_check_answerable_sees_entities_an_older_sdk_wrote(tmp_path):
    path = str(tmp_path / "old.sqlite")
    g = SelfGraph(store=SQLiteStore(path), namespace="ans")
    people = [{"name": n, "type": "Person"} for n in ("Ann", "Bob", "Cy", "Di")]
    run(g.insert.facts({"entities": [{"name": "Acme", "type": "Company"}, *people]}))
    run(g.check_answerable("Where is Acme?"))
    _old_writer(path, "Zorblax")
    run(g.close())
    assert _same_as_full_scan(path, read_only=True)[:3] == ["answerable"] * 3
    assert _same_as_full_scan(path)[:3] == ["answerable"] * 3
    with sqlite3.connect(path) as conn:
        assert conn.execute("SELECT count(*) FROM entity_terms_dirty").fetchone() == (0,)
        assert conn.execute("SELECT count(*) FROM entity_terms WHERE id = 'person:zorblax'").fetchone()[0] > 0
    _old_writer(
        path, "Plimby", drop=("entity_terms_insert", "entity_terms_update", "entity_terms_delete", "entity_terms_dirty")
    )
    assert _same_as_full_scan(path)[3:] == ["answerable", "answerable", "not_answerable", "not_answerable"]
