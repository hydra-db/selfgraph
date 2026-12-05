import asyncio
import os
import pathlib
import uuid
from urllib.parse import urlsplit, urlunsplit

import pytest
from helpers import run

from selfgraph import SelfGraph, StoreError, ValidationError

OWNER_URI = os.environ.get("SG_PG_HYDRADB_URI") or os.environ.get("PG_HYDRADB_URI")
asyncpg = pytest.importorskip("asyncpg") if OWNER_URI else None
pytestmark = pytest.mark.skipif(not OWNER_URI, reason="set SG_PG_HYDRADB_URI to a Postgres with pg_hydradb")
PROJECT = "3f2b8c1e-8f5c-4c2a-9d7e-1a2b3c4d5e6f"
SETUP = (pathlib.Path(__file__).parent / "fixtures" / "pg_hydradb_work.sql").read_text(encoding="utf-8")


async def _owner(sql: str, *args):
    conn = await asyncpg.connect(OWNER_URI)
    try:
        return await conn.fetch(sql, *args) if args else await conn.execute(sql)
    finally:
        await conn.close()


@pytest.fixture
def work():
    name = f"sg_{uuid.uuid4().hex[:10]}"
    run(_owner(SETUP.replace("__SCHEMA__", name).replace("__PROJECT__", PROJECT)))
    parts = urlsplit(OWNER_URI)
    reader = urlunsplit(parts._replace(netloc=f"{name}:pw-{name}@{parts.hostname}:{parts.port or 5432}"))
    yield name, reader
    run(_owner(f"SELECT hydradb.drop_graph('{name}'); DROP SCHEMA {name} CASCADE; DROP ROLE {name};"))


def _graph(work, **options):
    from selfgraph.stores.pg_hydradb import PgHydraDBStore

    name, reader = work
    return SelfGraph(PgHydraDBStore(reader, graph=name, **options))


def _code(call) -> str:
    with pytest.raises(StoreError) as caught:
        run(call())
    return caught.value.code


def test_retrieve_from_a_question_finds_the_rows_that_answer_it(work):
    g = _graph(work)
    result = run(g.retrieve("who works at Acme"))
    assert result.seeds[0].id == "company:acme"
    assert "GRAPH | Ann Lee -[WORKS_AT]-> Acme" in result.context
    assert "GRAPH | Chloé Durand -[WORKS_AT]-> Acme" in result.context
    assert "company:globex" not in {s.id for s in result.seeds}
    assert "truncated" not in result.model_dump()


def test_entity_ids_neighbors_paths_and_the_schema_draft_read_the_tables(work):
    g = _graph(work)
    assert run(g.entities.get("person:4")).name == "4"
    assert run(g.entities.get(f"project:{PROJECT}")).type == "Project"
    seeded = run(g.retrieve(entity_ids=["person:1"], depth=1))
    assert {e.id for e in seeded.subgraph.entities} == {"person:1", "person:2", "company:acme", f"project:{PROJECT}"}
    near = run(g.neighbors("person:3"))
    assert [(n.entity.id, n.distance) for n in near.neighbors] == [("company:acme", 1)]
    assert {r.id for r in near.relations} == {"relation:works_at:12", "relation:mentors:21"}
    path = run(g.find_path("person:2", "company:acme", direction="both"))
    assert [(s.relation.type, s.entity.id) for s in path.steps] == [
        ("MENTORS", "person:1"),
        ("WORKS_AT", "company:acme"),
    ]
    assert run(g.relations.get("relation:works_at:10")).to_entity == "company:acme"
    schema = run(g.store.draft_schema())
    assert [e.name for e in schema.entities] == ["Company", "Person", "Project"]
    assert {r.type: (r.from_.types, r.to.types) for r in schema.relations}["WORKS_AT"] == (["Person"], ["Company"])


def test_a_row_the_application_writes_shows_up_on_the_next_read(work):
    g = _graph(work)
    assert "Dana" not in run(g.retrieve("who works at Globex")).context
    run(
        _owner(
            f"INSERT INTO {work[0]}.people VALUES (5, 'Dana Wu'); INSERT INTO {work[0]}.employment VALUES (13, 5, 'globex')"
        )
    )
    assert "GRAPH | Dana Wu -[WORKS_AT]-> Globex" in run(g.retrieve("who works at Globex")).context


def test_writes_and_full_scans_are_refused_with_a_code(work):
    g = _graph(work)
    assert _code(lambda: g.entities.create("Eve", "Person")) == "read_only_store"
    assert _code(lambda: g.insert.facts({"entities": [{"type": "Person", "name": "Eve"}]})) == "read_only_store"
    assert _code(lambda: g.store.upsert_node("default", "Entity", "person:9", {})) == "read_only_store"
    assert _code(lambda: g.entities.list()) == "unsupported_read"
    assert _code(lambda: g.run_cypher("MATCH (n) RETURN n")) == "unsupported_read"
    grants = run(_owner("SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = $1", work[0]))
    assert {row["privilege_type"] for row in grants} == {"SELECT"}


def test_a_missing_paused_or_unreadable_graph_fails_to_connect(work):
    name, reader = work
    from selfgraph.stores.pg_hydradb import PgHydraDBStore

    missing = PgHydraDBStore(reader, graph="no_such_graph")
    assert _code(missing.initialize) == "graph_unavailable"
    run(_owner(f"REVOKE SELECT ON {name}.projects FROM {name}"))
    with pytest.raises(StoreError, match=f"grant SELECT on {name}.projects") as caught:
        run(_graph(work).initialize())
    assert caught.value.code == "graph_unavailable"
    assert f"pw-{name}" not in str(caught.value)
    run(
        _owner(
            f"GRANT SELECT ON {name}.projects TO {name}; ALTER TABLE {name}.people ALTER COLUMN full_name TYPE text USING upper(full_name)"
        )
    )
    with pytest.raises(StoreError, match="is paused") as caught:
        run(_graph(work).initialize())
    assert caught.value.code == "graph_unavailable"


def test_a_walk_cut_by_pg_hydradb_marks_the_result_truncated(work):
    name = work[0]
    run(_owner(f"INSERT INTO {name}.people SELECT g, 'P' || g FROM generate_series(100, 5200) g"))
    run(_owner(f"INSERT INTO {name}.employment SELECT g, g, 'globex' FROM generate_series(100, 5200) g"))
    g = _graph(work)
    near = run(g.neighbors("company:globex", limit=10_000))
    assert near.truncated
    assert 5000 <= len(near.neighbors) < 5102
    assert not run(g.neighbors("company:acme")).truncated


def test_edge_cases_of_keys_labels_names_and_first_use(work):
    from selfgraph.stores.pg_hydradb import PgHydraDBStore

    name, reader = work
    top, low = 2**63 - 1, -(2**63)
    run(
        _owner(
            f"CREATE TABLE {name}.big (id bigint PRIMARY KEY, name text); CREATE TABLE {name}.relation (id bigint PRIMARY KEY, name text);"
            f"CREATE TABLE {name}.link (id bigint PRIMARY KEY, a bigint NOT NULL REFERENCES {name}.big, b bigint NOT NULL REFERENCES {name}.relation);"
            f"INSERT INTO {name}.big VALUES ({top}, 'Top'), ({low}, 'Low'); INSERT INTO {name}.relation VALUES (1, 'Rel');"
            f"INSERT INTO {name}.link VALUES ({top}, {top}, 1); INSERT INTO {name}.people SELECT g, 'Annabelle ' || g FROM generate_series(50, 52) g;"
            f"INSERT INTO {name}.people VALUES (53, 'Ann'); GRANT SELECT ON ALL TABLES IN SCHEMA {name} TO {name};"
            f"""SELECT hydradb.create_graph('{name}_x', '[{{"label": "big", "table": "{name}.big", "key": "id"}},
              {{"label": "relation", "table": "{name}.relation", "key": "id"}}]', '[{{"label": "relation", "table": "{name}.link",
              "key": "id", "source": "a", "source_label": "big", "target": "b", "target_label": "relation"}}]')"""
        )
    )
    g = SelfGraph(PgHydraDBStore(reader, graph=f"{name}_x"))
    assert run(g.entities.get(f"big:{low}")).name == "Low"
    assert [n.entity.id for n in run(g.neighbors(f"big:{top}")).neighbors] == ["relation:1"]
    assert run(g.relations.get(f"relation:relation:{top}")).to_entity == "relation:1"
    assert run(g.entities.get(f"big:{top + 1}")) is None
    other = SelfGraph(g.store, namespace="tenant-b")
    with pytest.raises(ValidationError, match="serves namespace 'default', not 'tenant-b'"):
        run(other.entities.get(f"big:{low}"))
    people = PgHydraDBStore(reader, graph=name, seed_limit=2)
    assert [m.entity.id for m in run(SelfGraph(people).entities.find("Ann"))] == ["person:53"]
    later = PgHydraDBStore(reader, graph=f"{name}_y")
    assert _code(later.initialize) == "graph_unavailable"
    run(
        _owner(
            f"""SELECT hydradb.create_graph('{name}_y', '[{{"label": "person", "table": "{name}.people", "key": "id"}}]',
              '[{{"label": "prefers", "table": "{name}.mentorships", "key": "id", "source": "mentor_id",
              "source_label": "person", "target": "mentee_id", "target_label": "person"}}]')"""
        )
    )
    with pytest.raises(StoreError, match="'PREFERS', which Self Graph reserves"):
        run(later.initialize())
    fresh = PgHydraDBStore(reader, graph=name)

    async def together():
        return await asyncio.gather(*(fresh.get_node("default", "Entity", f"person:{i}") for i in (1, 2, 3, 53)))

    found = run(together())
    assert [p["name"] for p in found] == ["Ann Lee", "Bob Stone", "Chloé Durand", "Ann"]
    run(fresh.close())
    run(_owner(f"SELECT hydradb.drop_graph('{name}_x'); SELECT hydradb.drop_graph('{name}_y')"))


def test_a_row_a_walk_cut_is_walked_alone_after_that(work):
    name = work[0]
    run(_owner(f"INSERT INTO {name}.people SELECT g, 'P' || g FROM generate_series(100, 5200) g"))
    run(_owner(f"INSERT INTO {name}.employment SELECT g, g, 'globex' FROM generate_series(100, 5200) g"))
    g = _graph(work)
    run(g.initialize())
    walks, query = [], g.store._query

    async def counted(sql, *args):
        walks.extend([args[1]] if "reachable_edges" in sql else [])
        return await query(sql, *args)

    g.store._query = counted
    first = run(g.retrieve(entity_ids=["company:acme", "company:globex"], depth=1))
    cold, walks[:] = list(walks), []
    second = run(g.retrieve(entity_ids=["company:acme", "company:globex"], depth=1))
    assert first.truncated and second.truncated
    assert '{"company": ["globex"]}' in walks and len(walks) < len(cold)
    walks[:] = []
    assert len(run(g.neighbors("company:globex", limit=10_000)).neighbors) >= 5000
    assert walks.count('{"company": ["globex"]}') == 2
    run(g.store.close())
    later_page = g.store.match_edges("default", from_label="Entity", to_in=["company:globex"], skip=500)
    assert _code(lambda: later_page) == "store_closed"


def test_the_cli_and_the_mcp_server_read_the_graph_from_settings(work, capsys):
    import selfgraph.mcp.server as srv
    from selfgraph.cli import main
    from selfgraph.runtime import GraphSettings

    name, reader = work
    assert main(["--store", "postgres", "--uri", reader, "--database", name, "path", "person:2", "company:acme"]) == 0
    assert "company:acme" in capsys.readouterr().out
    run(srv.configure(GraphSettings(store="postgres", uri=reader, database=name, read_only=True)))
    try:
        result = run(srv.retrieve(query="who works at Acme"))
        assert "GRAPH | Ann Lee -[WORKS_AT]-> Acme" in result["context"]
    finally:
        run(srv.close())
