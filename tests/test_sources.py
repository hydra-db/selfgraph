from datetime import datetime, timedelta, timezone

import pytest
from helpers import AUTO_COMMIT, WORKS_AT_SPEC, fresh_graph, run

import selfgraph.resources.sources as sources_mod
from selfgraph import NotFoundError, ValidationError, _ops, decision_id, preference_id, relation_id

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


def test_sources_erase_removes_what_only_one_source_backs():
    g = fresh_graph("sources-erase")
    liked = {"subject_entity": "person:ann", "key": "company", "value_entity": "company:globex"}
    facts = {"entities": PEOPLE, "relations": [WORKS, ADVISES], "preferences": [liked]}
    first = run(g.insert.text("Ann advises Globex and likes it.", source_id="crm", facts=facts))
    run(g.insert.facts({"entities": PEOPLE[:2], "relations": [WORKS]}, source_id="wiki"))
    works, advises = relation_id(**WORKS), relation_id(**ADVISES)
    liked_id = preference_id("person:ann", "preference", "company", "company:globex")

    assert run(g.search("advises Globex", kinds=["passage"])).hits
    plan = run(g.sources.erase("crm", dry_run=True))
    assert plan.erased == sorted([advises, liked_id, "company:globex"])
    assert (plan.dry_run, plan.source_versions, plan.passages, plan.deleted_entities) == (True, 1, 1, 0)
    assert run(g.relations.get(advises)) is not None

    done = run(g.sources.erase("crm"))
    assert (done.dry_run, done.erased, done.evidence) == (False, plan.erased, plan.evidence)
    assert (done.deleted_entities, done.deleted_relation_versions, done.deleted_preference_versions) == (1, 1, 1)
    assert run(g.sources.get("crm")) is None
    assert [s.source_id for s in run(g.sources.list()).items] == ["wiki"]
    with pytest.raises(NotFoundError, match="does not exist"):
        run(g.relations.versions(advises))
    assert run(g.entities.get("company:globex")) is None
    assert run(g.relations.get(works)).source_count == 1
    assert run(g.entities.get("person:ann")).source_count == 1
    past = run(g.retrieve(entity_ids=["person:ann"], as_of=first.created_at))
    assert [r.id for r in past.subgraph.relations] == [works]
    assert run(g.search("advises Globex", kinds=["passage"])).hits == []
    with pytest.raises(NotFoundError, match="Source 'crm' does not exist"):
        run(g.sources.erase("crm"))
    with pytest.raises(ValidationError, match="dry_run must be a boolean"):
        run(g.sources.erase("wiki", dry_run="yes"))


def test_sources_erase_takes_back_the_values_only_that_source_wrote():
    g = fresh_graph("sources-erase-values")
    secret = "SSN-987-65-4321"
    knows = {"from_entity": "person:ann", "type": "KNOWS", "to_entity": "person:bob"}
    bob = {"type": "Person", "name": "Bob"}
    wiki_ann = {"type": "Person", "name": "Ann", "properties": {"team": "blue", "city": "Paris"}}
    smith = {"type": "Person", "name": "A. Smith"}
    wiki = {"entities": [wiki_ann, bob, smith], "relations": [{**knows, "properties": {"since": "2019"}}]}
    run(g.insert.facts(wiki, source_id="wiki"))
    ann = {
        "type": "Person",
        "name": "Ann",
        "aliases": [f"Annie {secret}"],
        "properties": {"ssn": secret, "team": "red", "city": "Paris", "desk": "4B"},
    }
    alias = {**smith, "properties": {"pin": f"pin {secret}"}}
    note = {"note": secret, "since": "2019"}
    crm = {
        "entities": [ann, bob, alias, PEOPLE[1]],
        "relations": [{**knows, "properties": note}, {**WORKS, "properties": {"note": secret}}],
    }
    run(g.insert.facts(crm, source_id="crm"))
    run(g.entities.merge("person:ann", "person:a-smith"))
    run(g.entities.update("person:ann", properties={"desk": "5C"}))

    run(g.sources.erase("crm"))
    kept = run(g.entities.get("person:ann"))
    assert (kept.aliases, kept.properties) == (["A. Smith"], {"team": "blue", "city": "Paris", "desk": "5C"})
    versions = run(g.relations.versions(relation_id(**knows)))
    assert {v.properties.get("note") for v in versions} == {None}
    assert all(v.properties["since"] == "2019" for v in versions)
    assert run(g.search(secret)).hits == []
    assert secret not in run(g.retrieve(f"Ann {secret}")).context
    assert secret not in run(g.diff("2000-01-01")).model_dump_json()


@pytest.mark.parametrize("mode", ["retire", "replace", "sync"])
def test_withdrawing_a_source_takes_back_the_aliases_only_it_added(mode):
    g = fresh_graph(f"sources-alias-{mode}")
    ann, bob = PEOPLE[0], {"type": "Person", "name": "Bob Stone"}
    run(g.entities.create("Ann", "Person", aliases=["Annie"]))
    named = {"entities": [{**ann, "aliases": ["Bob Stone", "Annie", "Nan"]}]}
    run(g.insert.text("Ann, also Bob Stone, Annie or Nan.", source_id="crm", facts=named))
    run(g.insert.facts({"entities": [{**ann, "aliases": ["nan"]}]}, source_id="wiki"))

    if mode == "retire":
        run(g.sources.retire("crm"))
    elif mode == "sync":
        run(g.insert.sync({"crm": ""}))
    else:
        result = run(g.insert.text("Ann.", source_id="crm", facts={"entities": [ann]}, replace_source=True))
        assert (result.entities[0].aliases, result.entities[0].outcome) == (["Annie", "Nan", "nan"], "updated")
    assert run(g.entities.get("person:ann")).aliases == ["Annie", "Nan", "nan"]
    run(g.insert.facts({"entities": [bob, PEOPLE[1]], "relations": [{**WORKS, "from_entity": "person:bob-stone"}]}))
    assert [rel.from_entity for rel in run(g.relations.list()).items] == ["person:bob-stone"]

    run(g.sources.retire("wiki"))
    assert run(g.entities.get("person:ann")).aliases == ["Annie"]


def test_an_alias_written_by_hand_after_its_source_was_retired_stays():
    g = fresh_graph("sources-alias-hand")
    named = {"entities": [{**PEOPLE[0], "aliases": ["Annie"]}]}
    run(g.insert.facts(named, source_id="crm"))
    run(g.sources.retire("crm"))
    assert run(g.entities.get("person:ann")).aliases == []
    run(g.entities.update("person:ann", aliases=["Annie"]))
    run(g.insert.facts(named, source_id="wiki"))
    run(g.sources.retire("wiki"))
    assert run(g.entities.get("person:ann")).aliases == ["Annie"]


def test_retiring_a_merged_entitys_source_keeps_the_aliases_it_brought():
    g = fresh_graph("sources-alias-merge")
    run(
        g.insert.facts({"entities": [{"type": "Person", "name": "A Lee", "aliases": ["Annie", "Al"]}]}, source_id="crm")
    )
    run(g.entities.create("Ann", "Person", aliases=["Annie"]))
    run(g.entities.merge("person:ann", "person:a-lee"))
    run(g.sources.retire("crm"))
    assert run(g.entities.get("person:ann")).aliases == ["Annie", "Al", "A Lee"]


@pytest.mark.parametrize("again", [False, True])
def test_retiring_a_source_keeps_an_alias_that_names_a_merged_entity(again):
    g = fresh_graph("sources-alias-absorbed")
    run(g.entities.create("Ann", "Person"))
    run(g.entities.create("Bob Stone", "Person", aliases=["Bobby"]))
    bob = {"type": "Person", "name": "Bob Stone"}
    named = {"entities": [{**PEOPLE[0], "aliases": ["Bob Stone", "Bobby", "Nan"]}, bob]}
    run(g.insert.text("Ann, also Bob Stone.", source_id="crm", facts=named))
    run(g.entities.merge("person:ann", "person:bob-stone"))
    kept, names = "person:ann", ["Bob Stone", "Bobby"]
    if again:
        run(g.entities.create("Carol", "Person"))
        run(g.entities.merge("person:carol", "person:ann"))
        kept, names = "person:carol", ["Ann", "Bob Stone", "Bobby", "Nan"]
    run(g.sources.retire("crm"))
    assert sorted(run(g.entities.get(kept)).aliases) == names
    later = run(g.insert.facts({"entities": [bob]}))
    assert later.entities[0].id == kept


def test_sources_erase_keeps_a_created_entity_and_drops_the_merges_that_moved_the_source():
    g = fresh_graph("sources-erase-created")
    run(g.entities.create("Ann", "Person"))
    run(g.entities.create("Bob", "Person"))
    robert = {"type": "Person", "name": "Robert"}
    run(g.insert.facts({"entities": PEOPLE[:2], "relations": [WORKS]}, source_id="crm"))
    run(g.insert.facts({"entities": [robert]}, source_id="crm"))
    merge = run(g.entities.merge("person:bob", "person:robert")).warnings[0].merge_id

    done = run(g.sources.erase("crm"))
    assert done.erased == sorted([relation_id(**WORKS), "company:acme"])
    assert [run(g.entities.get(eid)).source_count for eid in ("person:ann", "person:bob")] == [0, 0]
    assert run(g.entities.get("company:acme")) is None
    assert run(g.entities.merges("person:bob")).items == []
    with pytest.raises(NotFoundError, match="does not exist"):
        run(g.entities.unmerge(merge))
    assert run(g.entities.get("person:robert")) is None


def test_sources_erase_restores_what_the_source_superseded_from_its_own_start():
    g = fresh_graph("sources-erase-superseder", schema=WORKS_AT_SPEC, contradiction="supersede")
    acme = relation_id(**WORKS)
    globex = {**WORKS, "to_entity": "company:globex"}
    run(g.insert.facts({"entities": PEOPLE[:2], "relations": [WORKS]}, source_id="hr", event_time="2020-01-01"))
    run(g.insert.facts({"entities": PEOPLE[::2], "relations": [globex]}, source_id="bad", event_time="2022-01-01"))

    done = run(g.sources.erase("bad"))
    assert (done.erased, done.restored_relations) == (sorted([relation_id(**globex), "company:globex"]), 1)
    current = run(g.relations.get(acme))
    assert (current.is_current, current.event_time.date().isoformat()) == (True, "2020-01-01")
    seen = run(g.retrieve(entity_ids=["person:ann"], as_of="2023-06-01")).subgraph.relations
    assert [r.id for r in seen] == [acme]


def test_sources_erase_keeps_a_preference_context_and_previews_the_decisions_it_takes():
    g = fresh_graph("sources-erase-held")
    run(g.insert.facts({"entities": PEOPLE, "relations": [ADVISES]}, source_id="crm"))
    liked = {"subject_entity": "person:ann", "key": "company", "value_entity": "company:acme"}
    picked = {"title": "Pick adviser", "steps": [relation_id(**ADVISES)]}
    run(g.insert.facts({"preferences": [{**liked, "about_entity": "company:globex"}]}, source_id="wiki"))
    run(g.insert.facts({"decisions": [picked]}, source_id="wiki"))
    picked_id = decision_id(None, "Pick adviser")

    plan = run(g.sources.erase("crm", dry_run=True))
    assert plan.erased == sorted([relation_id(**ADVISES), picked_id])
    done = run(g.sources.erase("crm"))
    assert (done.erased, done.deleted_decisions, done.deleted_entities) == (plan.erased, 1, 0)
    assert run(g.entities.get("company:globex")) is not None
    [pref] = run(g.preferences.list()).items
    assert pref.about_entity == "company:globex"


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
