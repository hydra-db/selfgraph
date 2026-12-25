import json
from pathlib import Path

import pytest
from helpers import fresh_graph, run

from selfgraph import CypherStore, HydraDBStore, KuzuStore, SelfGraph, StoreError, ValidationError
from selfgraph.models import CypherResult

CASES = json.loads((Path(__file__).parent / "fixtures" / "query-plans.json").read_text(encoding="utf-8"))
JOBS = next(plan for plan, _ in CASES["plans"] if plan.get("relations"))


def test_plans_return_their_rows_or_name_the_part_at_fault():
    g = fresh_graph("plan", schema=CASES["schema"])
    run(g.insert.facts(CASES["facts"]))
    run(SelfGraph(store=g.store, namespace=f"{g.namespace}-other").entities.create("ab", "Person"))
    rid = run(g.relations.list(from_entity="person:0", type="WORKS_AT")).items[0].id
    run(g.relations.update(rid, set_properties={"role": "engineer"}))
    for plan, expected in CASES["plans"]:
        try:
            result = run(g.query(plan))
        except ValidationError as exc:
            assert expected in (None, [exc.code, exc.field, str(exc)]), plan
        else:
            assert (result.rows, result.columns) == (expected, plan["select"]), plan
    run(g.relations.delete(rid))
    assert [row["p.name"] for row in run(g.query(JOBS)).rows] == ["ab c"]


@pytest.mark.parametrize(("store", "name"), [(CypherStore, "cypher"), (HydraDBStore, "hydradb")])
def test_server_stores_render_their_own_dialect(store, name):
    ran = []

    class Recording(store):
        async def initialize(self):
            pass

        async def _run(self, query, params=None, **options):
            ran.append((query, params))
            return CypherResult()

    async def main():
        g = SelfGraph(store=Recording("bolt://127.0.0.1:1", auth=("neo4j", "unused")), namespace="n")
        result = await g.query({**JOBS, "where": [{"field": "c.id", "value": "company:acme"}]})
        await g.close()
        return result

    result = run(main())
    assert (result.query, result.params) == ran[-1]
    assert result.query == CASES[name]
    assert result.params == {"ns": "n", "p0": ["Company"], "p1": ["WORKS_AT"], "p2": "company:acme"}


def test_kuzu_seeks_a_node_id_on_its_primary_key(tmp_path):
    pytest.importorskip("kuzu")
    g = SelfGraph(store=KuzuStore(str(tmp_path / "g.kuzu"), buffer_pool_size=128 << 20), namespace="n")
    run(g.insert.facts(CASES["facts"]))
    where = [{"field": "c.id", "value": "Company:Acme"}, {"field": "p.id", "op": "ne", "value": "person:0"}]
    result = run(g.query({**JOBS, "where": where}))
    assert " AND b.pk = $p2 AND a.id <> $p3 RETURN " in result.query
    assert [row["p.name"] for row in result.rows] == ["ab c"]
    run(g.close())


def test_a_store_without_read_plan_refuses(monkeypatch):
    g = fresh_graph("plan-refused")
    monkeypatch.setattr(g.store, "read_plan", None)
    with pytest.raises(StoreError, match="cannot run a query plan") as caught:
        run(g.query(JOBS))
    assert caught.value.code == "unsupported_read"
