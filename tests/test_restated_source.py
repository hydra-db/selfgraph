from helpers import fresh_graph, run, utc

from selfgraph import Extraction


def _facts(*rows):
    """Build facts with one Thing per name and one relation per row.

    @param rows (tuple[str, str, str]): each relation as (from name, type, to name).
    @return (Extraction): the facts.
    """
    names = sorted({name for a, _, b in rows for name in (a, b)})
    return Extraction.model_validate(
        {
            "entities": [{"type": "Thing", "name": name} for name in names],
            "relations": [{"from_entity": f"thing:{a}", "type": t, "to_entity": f"thing:{b}"} for a, t, b in rows],
        }
    )


def _write(g, rows, *, restated, event_time):
    """Write facts as the whole of source "file" with its text unchanged, through the internal write path.

    @param g (SelfGraph): the graph.
    @param rows (list[tuple[str, str, str]]): the relations.
    @param restated (bool): whether the write restates the whole source.
    @param event_time (datetime): the default event time.
    @return (InsertResult): the insert result.
    """
    return run(
        g._apply_facts(
            _facts(*rows),
            source_id="file",
            parsed_text="ann's file",
            media_type="text/plain",
            metadata=None,
            default_event_time=event_time,
            replace_source=True,
            restated=restated,
        )
    )


def test_a_restated_source_retires_what_it_no_longer_produces():
    g = fresh_graph("restated")
    first = _write(g, [("ann", "CALLS", "bob"), ("ann", "CALLS", "cy")], restated=True, event_time=utc(2024))
    bob, cy = (r.id for r in first.relations)
    kept = _write(g, [("ann", "CALLS", "bob")], restated=False, event_time=utc(2025))
    assert kept.source_version == first.source_version
    assert kept.source_diff.model_dump() == {"kept": [bob], "added": [], "retired": []}
    assert run(g.relations.get(cy)).is_current
    second = _write(g, [("ann", "CALLS", "bob")], restated=True, event_time=utc(2025))
    assert second.source_version == first.source_version
    assert second.source_diff.model_dump() == {"kept": [bob], "added": [], "retired": [cy]}
    assert [(w.code, w.message) for w in second.warnings] == [
        ("fact_retired_by_source", f"relation {cy} was retired: source file no longer states it")
    ]
    [retired] = run(g.relations.versions(cy))
    assert (retired.is_current, retired.invalidated_at, retired.invalidated_by) == (
        False,
        utc(2025),
        second.source_version,
    )
    assert run(g.relations.get(bob)).is_current
    assert "ann -[CALLS]-> cy" not in run(g.retrieve("ann cy")).context
    assert "ann -[CALLS]-> cy" in run(g.retrieve("ann cy", as_of=utc(2024, 6))).context


def test_a_restated_source_keeps_what_other_support_keeps_current():
    g = fresh_graph("restated-kept")
    rows = [("ann", "CALLS", name) for name in ("bob", "cy", "dan", "eve", "fay")]
    bob, cy, dan, eve, fay = (r.id for r in _write(g, rows, restated=True, event_time=utc(2024)).relations)
    run(g.insert.facts(_facts(("ann", "CALLS", "cy")), source_id="other"))
    run(g.relations.update(dan, evidence=[{"source_id": "file"}]))
    run(g.relations.certify(eve, by="lead"))
    result = _write(g, rows[:1], restated=True, event_time=utc(2025))
    assert result.source_diff.model_dump() == {"kept": [bob], "added": [], "retired": [fay]}
    assert sorted(w.code for w in result.warnings) == ["certified_kept", "fact_retired_by_source"]
    assert [run(g.relations.get(rid)).is_current for rid in (cy, dan, eve)] == [True, True, True]
    assert run(g.relations.versions(fay))[0].invalidated_by == result.source_version


def test_replacing_a_source_rewrites_changed_source_counts_in_batches(monkeypatch):
    g = fresh_graph("restatedbatch")
    n = 200
    facts = {
        "entities": (
            [{"type": "Person", "name": f"Person {i}"} for i in range(n)]
            + [{"type": "Company", "name": f"Company {i}"} for i in range(n)]
        ),
        "relations": [
            {"from_entity": f"person:person-{i}", "type": "WORKS_AT", "to_entity": f"company:company-{i}"}
            for i in range(n)
        ],
    }
    run(g.insert.text("seed", source_id="doc", facts=facts))
    calls = []
    real = g.store.upsert_nodes

    async def counting(*args, **kwargs):
        calls.append(1)
        return await real(*args, **kwargs)

    monkeypatch.setattr(g.store, "upsert_nodes", counting)
    half = n // 2
    facts_v2 = {
        "entities": facts["entities"][:half] + facts["entities"][n : n + half],
        "relations": facts["relations"][:half],
    }
    run(g.insert.text("seed v2", source_id="doc", facts=facts_v2, replace_source=True))
    assert len(calls) <= 25
    assert run(g.entities.get("person:person-150")).source_count == 0
    assert run(g.entities.get("person:person-50")).source_count == 1
