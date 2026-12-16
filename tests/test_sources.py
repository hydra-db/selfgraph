from datetime import datetime, timedelta, timezone

import pytest
from helpers import AUTO_COMMIT, WORKS_AT_SPEC, fresh_graph, run

import selfgraph.resources.sources as sources_mod
from selfgraph import NotFoundError, ValidationError, _ops, preference_id, relation_id

PEOPLE = [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}, {"type": "Company", "name": "Globex"}]
WORKS = {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}
ADVISES = {"from_entity": "person:ann", "type": "ADVISES", "to_entity": "company:globex"}


def test_sources_list_get_and_retire_what_one_source_wrote():
    g = fresh_graph("sources")
    first = run(g.insert.facts({"entities": PEOPLE, "relations": [WORKS, ADVISES]}, source_id="crm"))
    run(g.insert.facts({"entities": PEOPLE[:2], "relations": [WORKS]}, source_id="wiki"))
    works, advises = relation_id(**WORKS), relation_id(**ADVISES)

    page = run(g.sources.list(limit=1))
    assert [s.source_id for s in page.items] == ["crm"]
    rest = run(g.sources.list(limit=1, cursor=page.next_cursor))
    assert ([s.id for s in rest.items], rest.next_cursor) == (["source:wiki"], None)
    crm = page.items[0]
    assert (crm.entities, crm.relations, crm.preferences, crm.decisions) == (3, 2, 0, 0)
    assert crm.source_version == crm.versions[0].id == first.source_version
    assert (crm.created_at, crm.retired_at) == (first.created_at, None)

    at = datetime.now(timezone.utc)
    result = run(g.sources.retire("crm", at=at))
    assert (result.source_id, result.source_diff.retired) == ("crm", [advises])
    assert [w.code for w in result.warnings] == ["fact_retired_by_source"]
    assert {w.source_id for w in result.warnings} == {"crm"}
    assert run(g.relations.get(advises)) is None
    assert run(g.relations.get(works)).source_count == 1

    def related(**when):
        return sorted(r.id for r in run(g.retrieve(entity_ids=["person:ann"], **when)).subgraph.relations)

    assert related(as_of=first.created_at) == sorted([works, advises])
    assert related() == [works]
    gone = run(g.sources.get("crm"))
    assert (gone.source_version, gone.retired_at, gone.entities, gone.relations) == (None, at, 0, 0)
    assert len(gone.versions) == 1
    assert run(g.sources.get("wiki")).relations == 1
    again = run(g.sources.retire("crm"))
    assert (again.source_diff.retired, again.warnings) == ([], [])


def test_sources_reject_an_unknown_source_and_a_future_time():
    g = fresh_graph("sources-bad")
    run(g.insert.facts({"entities": PEOPLE[:1]}, source_id="crm"))
    assert run(g.sources.get("nope")) is None
    with pytest.raises(NotFoundError, match="Source 'nope' does not exist"):
        run(g.sources.retire("nope"))
    with pytest.raises(ValidationError, match="is in the future"):
        run(g.sources.retire("crm", at=datetime.now(timezone.utc) + timedelta(days=1)))
    with pytest.raises(ValidationError, match="source_id cannot be empty"):
        run(g.sources.get(" "))
    with pytest.raises(ValidationError, match="unknown option"):
        run(g.sources.retire("crm", mode="erase"))
    assert run(g.sources.get("crm")).source_version is not None


def test_a_retire_that_fails_partway_finishes_on_retry(monkeypatch):
    g = fresh_graph("sources-retry")
    run(g.insert.facts({"entities": PEOPLE, "relations": [WORKS, ADVISES]}, source_id="crm"))
    run(g.insert.facts({"entities": PEOPLE[:2], "relations": [WORKS]}, source_id="wiki"))

    async def crash(*args, **kwargs):
        raise RuntimeError("crash")

    with monkeypatch.context() as patch:
        patch.setattr(_ops, "_write_source_counts", crash)
        with pytest.raises(RuntimeError, match="crash"):
            run(g.sources.retire("crm"))
    run(g.sources.retire("crm"))
    assert run(g.relations.get(relation_id(**WORKS))).source_count == 1
    assert run(g.entities.get("person:ann")).source_count == 1
    assert run(g.relations.get(relation_id(**ADVISES))) is None
    assert run(g.sources.get("crm")).source_version is None


def _replace_without_repeating_retirement(g, globex):
    initech = {"type": "Company", "name": "Initech"}
    initech_rel = {"from_entity": "person:ann", "type": "ADVISES", "to_entity": "company:initech"}
    initech_id = relation_id(**initech_rel)

    first = run(
        g.insert.text(
            "Ann works at Globex and advises Initech.",
            source_id="doc2",
            replace_source=True,
            event_time="2024-01-01",
            facts={"entities": [PEOPLE[0], PEOPLE[2], initech], "relations": [globex, initech_rel]},
        )
    )
    second = run(
        g.insert.text(
            "Ann works at Globex and advises Initech.",
            source_id="doc2",
            replace_source=True,
            event_time="2024-06-01",
            facts={"entities": [PEOPLE[0], PEOPLE[2]], "relations": [globex]},
        )
    )
    assert second.source_diff.retired == [initech_id]
    versions_after_second = run(g.relations.versions(initech_id))
    assert len(versions_after_second) == 1
    retired_at = versions_after_second[0].invalidated_at
    assert retired_at is not None
    assert versions_after_second[0].invalidated_by == first.source_version

    third = run(
        g.insert.text(
            "Ann works at Globex.",
            source_id="doc2",
            replace_source=True,
            event_time="2024-09-01",
            facts={"entities": [PEOPLE[0], PEOPLE[2]], "relations": [globex]},
        )
    )
    assert third.source_diff.retired == []
    assert [w for w in third.warnings if w.code == "fact_retired_by_source"] == []
    versions_after_third = run(g.relations.versions(initech_id))
    assert len(versions_after_third) == 1
    assert versions_after_third[0].invalidated_at == retired_at
    assert versions_after_third[0].invalidated_by == first.source_version


def test_same_text_replace_does_not_re_report_retirement_with_no_supported_rival():
    schema = {
        **WORKS_AT_SPEC,
        "relations": [*WORKS_AT_SPEC["relations"], {"type": "ADVISES", "from": {"types": ["Person"], "max_count": 1}}],
    }
    g = fresh_graph("sources-restated-unsupported", schema=schema, contradiction="supersede")
    oldco = {"type": "Company", "name": "Oldco"}
    initech = {"type": "Company", "name": "Initech"}
    old_rel = {**ADVISES, "to_entity": "company:oldco"}
    new_rel = {**ADVISES, "to_entity": "company:initech"}
    old_id, new_id = relation_id(**old_rel), relation_id(**new_rel)
    globex = {**WORKS, "to_entity": "company:globex"}
    text = "Ann works at Globex and advises Initech."
    run(
        g.insert.text(
            "Ann advises Oldco.",
            source_id="doc0",
            event_time="2010-01-01",
            facts={"entities": [PEOPLE[0], oldco], "relations": [old_rel]},
        )
    )
    run(
        g.insert.text(
            text,
            source_id="doc2",
            replace_source=True,
            event_time="2024-01-01",
            facts={"entities": [PEOPLE[0], PEOPLE[2], initech], "relations": [globex, new_rel]},
        )
    )
    assert run(g.relations.versions(old_id))[0].invalidated_by == new_id
    run(g.sources.retire("doc0"))

    def record():
        return run(
            g.insert.text(
                text,
                source_id="doc2",
                replace_source=True,
                facts={"entities": [PEOPLE[0], PEOPLE[2]], "relations": [globex]},
            )
        )

    assert record().source_diff.retired == [new_id]
    retried = record()
    assert retried.source_diff.retired == []
    assert not any(w.code == "fact_retired_by_source" for w in retried.warnings)
    assert run(g.relations.get(old_id)) is None
    assert run(g.relations.get(new_id)) is None


@pytest.mark.parametrize("mode", ["retire", "replace", "restated"])
def test_a_retire_or_replace_cut_off_before_restore_finishes_on_retry(monkeypatch, mode):
    schema = {**WORKS_AT_SPEC, "relations": [*WORKS_AT_SPEC["relations"], {"type": "ADVISES"}]}
    g = fresh_graph(f"sources-restore-{mode}", schema=schema, contradiction="supersede")
    acme = {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}
    globex = {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:globex"}
    run(
        g.insert.text(
            "Ann works at Acme.",
            source_id="doc1",
            event_time="2020-01-01",
            facts={"entities": PEOPLE[:2], "relations": [acme]},
        )
    )
    if mode == "restated":
        _replace_without_repeating_retirement(g, globex)
    else:
        run(
            g.insert.text(
                "Ann works at Globex.",
                source_id="doc2",
                event_time="2024-01-01",
                facts={"entities": [PEOPLE[0], PEOPLE[2]], "relations": [globex]},
            )
        )
    text = "Ann works at Globex." if mode == "restated" else "Ann moved on."

    def replace():
        return run(
            g.insert.text(text, source_id="doc2", replace_source=True, facts={"entities": PEOPLE[:1], "relations": []})
        )

    acme_id = relation_id(**acme)
    original = g.store.create_edges

    async def flaky(ns, from_label, to_label, rows):
        if any(row[3].get("id") == acme_id for row in rows):
            raise ConnectionError("store disconnected")
        return await original(ns, from_label, to_label, rows)

    if AUTO_COMMIT:
        with monkeypatch.context() as patch:
            patch.setattr(g.store, "create_edges", flaky)
            with pytest.raises(ConnectionError, match="store disconnected"):
                if mode == "retire":
                    run(g.sources.retire("doc2"))
                else:
                    replace()
    result = run(g.sources.retire("doc2")) if mode == "retire" else replace()
    assert result.source_diff.retired == [relation_id(**globex)]
    if mode == "restated":
        assert replace().source_diff.retired == []
    assert [r.to_entity for r in run(g.relations.list()).items] == ["company:acme"]
    assert run(g.relations.get(relation_id(**globex))) is None
    assert (run(g.sources.get("doc2")).source_version is not None) is (mode != "retire")


@pytest.mark.skipif(not AUTO_COMMIT, reason="auto-commit stores keep earlier writes when restore fails")
def test_a_preference_retire_cut_off_before_restore_keeps_retirement_time(monkeypatch):
    g = fresh_graph("sources-pref-restore")
    liked = {"subject_entity": "person:ann", "key": "company", "value_entity": "company:acme", "stance": "preference"}
    avoided = {**liked, "stance": "disinterest"}
    run(
        g.insert.text(
            "Ann prefers Acme.",
            source_id="doc1",
            event_time="2020-01-01",
            facts={"entities": PEOPLE[:2], "preferences": [liked]},
        )
    )
    run(
        g.insert.text(
            "Ann avoids Acme.",
            source_id="doc2",
            event_time="2024-01-01",
            facts={"entities": PEOPLE[:2], "preferences": [avoided]},
        )
    )
    liked_id = preference_id("person:ann", "preference", "company", "company:acme")
    t1 = datetime.now(timezone.utc).replace(microsecond=0) - timedelta(hours=2)
    t2 = t1 + timedelta(hours=1)
    between = t1 + timedelta(minutes=30)
    original = g.store.create_edges

    async def flaky(ns, from_label, to_label, rows):
        if any(row[3].get("id") == liked_id for row in rows):
            raise ConnectionError("store disconnected")
        return await original(ns, from_label, to_label, rows)

    with monkeypatch.context() as patch:
        patch.setattr(g.store, "create_edges", flaky)
        patch.setattr(sources_mod, "now", lambda: t1)
        with pytest.raises(ConnectionError, match="store disconnected"):
            run(g.sources.retire("doc2"))

    with monkeypatch.context() as patch:
        patch.setattr(sources_mod, "now", lambda: t2)
        run(g.sources.retire("doc2"))

    restored = run(g.preferences.get(liked_id))
    assert restored is not None
    assert restored.event_time == t1
    assert "prefers Acme" in run(g.retrieve("Ann", as_of=between)).context
