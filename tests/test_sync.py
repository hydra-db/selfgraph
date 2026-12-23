import pytest
from helpers import AUTO_COMMIT, CountingExtractor, FakeLLM, extracting_llm, fresh_graph, new_graph, run

from selfgraph import ExtractionError, ValidationError, _ops


def statuses(result):
    return {s.source_id: s.status for s in result.sources}


def test_second_sync_of_the_same_text_extracts_and_writes_nothing():
    counter = CountingExtractor()
    g = fresh_graph("sync", extractor=counter)
    sources = {"a.md": "ann KNOWS bob", "b.md": "bob WORKS_AT acme"}
    first = run(g.insert.sync(sources))
    assert statuses(first) == {"a.md": "added", "b.md": "added"}
    assert counter.calls == 2
    added = first.sources[0]
    assert added.source_version == added.result.source_version
    assert added.source_diff == added.result.source_diff and len(added.source_diff.added) == 1
    second = run(g.insert.sync(sources))
    assert statuses(second) == {"a.md": "unchanged", "b.md": "unchanged"}
    assert counter.calls == 2
    assert [(s.source_version, s.source_diff, s.result) for s in second.sources] == [
        (s.source_version, None, None) for s in first.sources
    ]
    assert second.warnings == []
    diff = run(g.diff(first.sources[1].result.created_at))
    assert (diff.entities_created, diff.relations_added, diff.relations_revised, diff.relations_retired) == (
        [],
        [],
        [],
        [],
    )


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store keeps the version marks of a stopped restore")
def test_a_restore_stopped_after_its_version_marks_leaves_the_next_insert_counting_exactly(monkeypatch):
    g = fresh_graph("sync-count-restore", extractor=CountingExtractor())
    files = {f"{i}.md": "ann KNOWS bob" for i in range(17)}
    run(g.insert.sync({**files, "a.md": "ann KNOWS bob"}))
    run(g.insert.sync({"a.md": ""}))
    run(g.insert.sync({"new.md": "ann KNOWS bob"}))
    assert run(g.entities.get("thing:ann")).source_count == 18
    real = g.store.upsert_nodes

    async def stop(ns, label, rows, *args, **kwargs):
        """Stop the restore right after it writes its version marks, as a dropped connection does, once.

        @param ns (str): the namespace.
        @param label (str): the node label.
        @param rows (list[tuple[str, dict]]): the nodes to write.
        @param args (Any): the call's other arguments.
        @param kwargs (Any): the call's options.
        @return (Any): what the store returns, unless the write restores a version, which raises.
        """
        result = await real(ns, label, rows, *args, **kwargs)
        if label == "SourceVersion" and any(props.get("replaced_by", "") is None for _, props in rows):
            monkeypatch.setattr(g.store, "upsert_nodes", real)
            raise RuntimeError("connection lost")
        return result

    monkeypatch.setattr(g.store, "upsert_nodes", stop)
    try:
        run(g.insert.sync({"a.md": "ann KNOWS bob"}))
    except RuntimeError:
        pass
    monkeypatch.setattr(g.store, "upsert_nodes", real)
    run(g.insert.sync({"other.md": "ann KNOWS bob"}))
    assert run(g.entities.get("thing:ann")).source_count == 20
    witness = run(g.store.match_nodes(g.namespace, "SourceCountWitness", equals={"target_id": "thing:ann"}))
    assert [w["count"] for w in witness] == [20]


def test_an_as_of_read_before_a_removal_still_quotes_the_removed_source():
    g = fresh_graph("sync-count-as-of", extractor=CountingExtractor())
    first = run(g.insert.sync({"a.md": "ann KNOWS bob"}))
    then = first.sources[0].result.created_at
    run(g.insert.sync({"a.md": ""}))
    assert run(g.entities.get("thing:ann")).source_count == 0

    def quoted(**at):
        return "SOURCE | ann KNOWS bob" in run(g.retrieve(entity_ids=["thing:ann"], **at)).context

    assert (quoted(as_of=then), quoted(known_at=then), quoted()) == (True, True, False)


async def crash(*args, **kwargs):
    raise RuntimeError("crash mid-write")


def test_a_sync_that_failed_mid_write_is_written_again(monkeypatch):
    g = fresh_graph("sync-crash", extractor=CountingExtractor())
    monkeypatch.setattr(_ops, "upsert_relations", crash)
    assert statuses(run(g.insert.sync({"a.md": "ann KNOWS bob"}))) == {"a.md": "failed"}
    monkeypatch.undo()
    retry = run(g.insert.sync({"a.md": "ann KNOWS bob"}))
    assert statuses(retry) == {"a.md": "added"}
    assert [r.type for r in run(g.relations.list()).items] == ["KNOWS"]


def test_a_failed_sync_back_to_an_older_text_is_written_again(monkeypatch):
    g = fresh_graph("sync-crash-back", extractor=CountingExtractor())
    first = run(g.insert.sync({"a.md": "ann KNOWS bob"}))
    run(g.insert.sync({"a.md": "ann LIKES tea"}))
    monkeypatch.setattr(_ops, "upsert_preferences", crash)
    assert statuses(run(g.insert.sync({"a.md": "ann KNOWS bob"}))) == {"a.md": "failed"}
    monkeypatch.undo()
    retry = run(g.insert.sync({"a.md": "ann KNOWS bob"}))
    assert statuses(retry) == {"a.md": "updated"}
    assert retry.sources[0].source_version == first.sources[0].source_version
    assert [r.type for r in run(g.relations.list()).items] == ["KNOWS"]


def test_a_later_sync_replaces_the_version_a_failed_sync_left(monkeypatch):
    g = fresh_graph("sync-crash-orphan", extractor=CountingExtractor())
    run(g.insert.sync({"a.md": "ann KNOWS bob"}))
    monkeypatch.setattr(_ops, "upsert_relations", crash)
    assert statuses(run(g.insert.sync({"a.md": "zed KNOWS quux"}))) == {"a.md": "failed"}
    monkeypatch.undo()
    run(g.insert.sync({"a.md": "ann LIKES tea"}))
    assert run(g.search("quux", kinds=["passage"])).hits == []
    assert [r.text for r in run(g.retrieve("zed quux")).context_records if r.kind == "passage"] == []


def test_removing_a_source_whose_only_sync_failed_retires_its_version(monkeypatch):
    g = fresh_graph("sync-crash-remove", extractor=CountingExtractor())
    monkeypatch.setattr(_ops, "upsert_relations", crash)
    assert statuses(run(g.insert.sync({"a.md": "zed KNOWS quux"}))) == {"a.md": "failed"}
    monkeypatch.undo()
    left = {"a.md": "removed"} if AUTO_COMMIT else {}
    assert statuses(run(g.insert.sync({}, remove_missing=True))) == left
    assert run(g.search("quux", kinds=["passage"])).hits == []


def test_a_source_with_a_failed_chunk_is_extracted_again_on_the_next_sync():
    from selfgraph.extraction.extractor import _EntitiesOut, _EntityOut

    failing = [True]

    def entities(system, user):
        if failing[0] and "Bob" in user:
            raise RuntimeError("provider 500")
        return _EntitiesOut(entities=[_EntityOut(type="Person", name=n) for n in ("Ann", "Bob") if n in user])

    g = fresh_graph("sync-partial", llm=FakeLLM({"_EntitiesOut": entities}))
    sources = {"notes.md": "Ann likes tea. " * 400 + "\n\n" + "Bob likes coffee. " * 400}
    first = run(g.insert.sync(sources))
    assert statuses(first) == {"notes.md": "added"}
    assert "extraction_partial_failure" in [w.code for w in first.warnings]
    assert [e.name for e in run(g.entities.list()).items] == ["Ann"]
    assert statuses(run(g.insert.sync(sources))) == {"notes.md": "updated"}
    failing[0] = False
    retried = run(g.insert.sync(sources))
    assert statuses(retried) == {"notes.md": "updated"}
    assert retried.warnings == []
    assert sorted(e.name for e in run(g.entities.list()).items) == ["Ann", "Bob"]
    assert statuses(run(g.insert.sync(sources))) == {"notes.md": "unchanged"}


class FailingExtractor(CountingExtractor):
    async def extract(self, document):
        """Fail on a text that says BOOM, and read the others as CountingExtractor does.

        @param document (ParsedDocument): the text.
        @return (Extraction): the entities and relations.
        """
        if "BOOM" in document.text:
            raise RuntimeError("provider 500")
        return await super().extract(document)


def test_a_failing_source_is_reported_and_the_rest_still_sync():
    g = fresh_graph("sync-fail", extractor=FailingExtractor())
    old = run(g.insert.sync({"old.md": "olga KNOWS oleg"})).sources[0].result.relations[0].id
    result = run(g.insert.sync({"a.md": "ann KNOWS bob", "b.md": "BOOM", "c.md": "cid LIKES tea"}, remove_missing=True))
    assert statuses(result) == {"a.md": "added", "b.md": "failed", "c.md": "added"}
    failed = result.sources[1]
    assert (failed.source_version, failed.source_diff, failed.result) == (None, None, None)
    assert [(w.code, w.source_id, w.message) for w in result.warnings] == [
        ("source_failed", "b.md", "b.md failed: ExtractionError: extraction failed: provider 500")
    ]
    assert run(g.relations.get(old)).is_current
    again = run(g.insert.sync({"a.md": "ann KNOWS bob", "c.md": "cid LIKES tea"}, remove_missing=True))
    assert statuses(again) == {"a.md": "unchanged", "c.md": "unchanged", "old.md": "removed"}


def test_an_llm_error_every_source_would_hit_stops_the_sync():
    llm = FakeLLM({"_EntitiesOut": ExtractionError("no API key for LLM provider openai", code="llm_auth_failed")})
    g = fresh_graph("sync-keyless", llm=llm)
    with pytest.raises(ExtractionError) as caught:
        run(g.insert.sync({"a.md": "Ann met Bob.", "b.md": "Cid met Dee.", "c.md": "Eve met Fay."}))
    assert caught.value.code == "llm_auth_failed"
    assert llm.calls and all("Ann met Bob." in user for _, _, user in llm.calls)


def test_a_changed_extraction_extracts_an_unchanged_text_again():
    g = fresh_graph("sync-reextract", extraction="regex")
    sources = {"a.md": "Ann Lee works at Acme Corp."}
    run(g.insert.sync(sources))
    llm = extracting_llm([("Person", "Ann Lee"), ("Company", "Acme Corp")], [("Ann Lee", "WORKS_AT", "Acme Corp")])
    upgraded = new_graph(store=g.store, namespace=g.namespace, llm=llm)
    first = run(upgraded.insert.sync(sources))
    assert statuses(first) == {"a.md": "updated"}
    calls = len(llm.calls)
    assert calls > 0
    relations = run(upgraded.relations.list()).items
    assert [(r.from_entity, r.type, r.to_entity) for r in relations] == [("person:ann-lee", "WORKS_AT", "company:acme")]
    assert statuses(run(upgraded.insert.sync(sources))) == {"a.md": "unchanged"} and len(llm.calls) == calls
    guided = run(upgraded.insert.sync(sources, instructions={"entities": "Only people."}))
    assert statuses(guided) == {"a.md": "updated"} and len(llm.calls) == 2 * calls


class DownExtractor:
    async def extract(self, document):
        """Fail like a provider that is down.

        @param document (ParsedDocument): the text.
        @return (Extraction): never returns.
        """
        raise RuntimeError("provider down")


def test_hosts_with_different_extraction_settings_warn_once_per_sync():
    g = fresh_graph("sync-settings-changed", extraction="regex")
    sources = {"a.md": "ann KNOWS bob", "b.md": "cid LIKES tea"}
    run(g.insert.sync(sources))
    down = new_graph(store=g.store, namespace=g.namespace, extractor=DownExtractor())
    failed = run(down.insert.sync(sources))
    assert statuses(failed) == {"a.md": "failed", "b.md": "failed"}
    assert not [w for w in failed.warnings if w.code == "extraction_settings_changed"]
    custom = new_graph(store=g.store, namespace=g.namespace, extractor=CountingExtractor())
    first = run(custom.insert.sync({**sources, "c.md": "dan KNOWS eve"}))
    assert statuses(first) == {"a.md": "updated", "b.md": "updated", "c.md": "added"}
    assert [(w.code, w.source_id, w.message) for w in first.warnings if w.code == "extraction_settings_changed"] == [
        (
            "extraction_settings_changed",
            None,
            "extracted 2 source(s) with unchanged text again because they were last extracted with tier 'regex' "
            "and this sync runs tier 'custom'; hosts that sync one graph with different extraction settings extract "
            "it all again on every sync",
        )
    ]
    assert not [w for w in run(custom.insert.sync(sources)).warnings if w.code == "extraction_settings_changed"]
    assert not [w for w in run(g.insert.sync(sources, force=True)).warnings if w.code == "extraction_settings_changed"]
    upgraded = new_graph(store=g.store, namespace=g.namespace, llm=extracting_llm([("Person", "Ann")], []))
    run(upgraded.insert.sync({"a.md": "ann KNOWS bob"}))
    back = run(custom.insert.sync(sources))
    assert [w.message for w in back.warnings if w.code == "extraction_settings_changed"] == [
        "extracted 2 source(s) with unchanged text again because they were last extracted with tier 'regex' or other "
        "chunking or LLM settings and this sync runs tier 'custom'; hosts that sync one graph with different "
        "extraction settings extract it all again on every sync"
    ]


def test_force_extracts_again_and_retires_what_the_text_no_longer_yields():
    counter = CountingExtractor()
    g = fresh_graph("sync-force", extractor=counter)
    first = run(g.insert.sync({"a.md": "ann KNOWS bob"}))
    knows = first.sources[0].result.relations[0].id
    assert statuses(run(g.insert.sync({"a.md": "ann KNOWS bob"}))) == {"a.md": "unchanged"}
    counter.extract = _yields_likes(counter.extract)
    forced = run(g.insert.sync({"a.md": "ann KNOWS bob"}, force=True))
    assert statuses(forced) == {"a.md": "updated"} and counter.calls == 2
    assert forced.sources[0].source_diff.retired == [knows]
    assert run(g.relations.get(knows)) is None
    with pytest.raises(ValidationError, match="^force must be a boolean"):
        run(g.insert.sync({"a.md": "ann KNOWS bob"}, force="yes"))


def test_a_re_extraction_that_failed_mid_write_is_extracted_again(monkeypatch):
    g = fresh_graph("sync-crash-reextract", extraction="regex")
    run(g.insert.sync({"a.md": "ann KNOWS bob"}))
    custom = new_graph(store=g.store, namespace=g.namespace, extractor=CountingExtractor())
    monkeypatch.setattr(_ops, "upsert_relations", crash)
    assert statuses(run(custom.insert.sync({"a.md": "ann KNOWS bob"}))) == {"a.md": "failed"}
    monkeypatch.undo()
    assert statuses(run(custom.insert.sync({"a.md": "ann KNOWS bob"}))) == {"a.md": "updated"}


def test_a_retry_of_a_failed_chunk_that_failed_mid_write_is_extracted_again(monkeypatch):
    from selfgraph.extraction.extractor import _EntitiesOut, _EntityOut

    failing = [True]

    def entities(system, user):
        if failing[0] and "Bob" in user:
            raise RuntimeError("provider 500")
        return _EntitiesOut(entities=[_EntityOut(type="Person", name=n) for n in ("Ann", "Bob") if n in user])

    g = fresh_graph("sync-partial-crash", llm=FakeLLM({"_EntitiesOut": entities}))
    sources = {"notes.md": "Ann likes tea. " * 400 + "\n\n" + "Bob likes coffee. " * 400}
    assert "extraction_partial_failure" in [w.code for w in run(g.insert.sync(sources)).warnings]
    failing[0] = False
    monkeypatch.setattr(_ops, "upsert_relations", crash)
    assert statuses(run(g.insert.sync(sources))) == {"notes.md": "failed"}
    monkeypatch.undo()
    assert sorted(e.name for e in run(g.entities.list()).items) == (["Ann", "Bob"] if AUTO_COMMIT else ["Ann"])
    retried = run(g.insert.sync(sources))
    assert statuses(retried) == {"notes.md": "updated"}
    assert retried.warnings == []
    assert sorted(e.name for e in run(g.entities.list()).items) == ["Ann", "Bob"]
    assert statuses(run(g.insert.sync(sources))) == {"notes.md": "unchanged"}


def _yields_likes(extract):
    async def run_it(document):
        """Extract as before, from the text with KNOWS read as LIKES.

        @param document (ParsedDocument): the text.
        @return (Extraction): the entities and relations.
        """
        return await extract(document.model_copy(update={"text": document.text.replace("KNOWS", "LIKES")}))

    return run_it


@pytest.mark.parametrize(
    ("sources", "message"),
    [
        (["a.md"], "^sources must be a mapping of source id to text, got array$"),
        ({1: "x"}, "^source_id must be a string, got number$"),
        ({" ": "x"}, "^source_id cannot be empty$"),
        ({"a.md": "a\x00b"}, r"^sources\['a.md'\] must be text without NUL characters$"),
        ({"a.md": 3}, r"^sources\['a.md'\] must be text without NUL characters$"),
        ({}, "^folder cannot be empty$"),
    ],
)
def test_sync_rejects_bad_sources_before_any_write(sources, message):
    counter = CountingExtractor()
    g = fresh_graph("sync-bad", extractor=counter)
    folder = " " if sources == {} else None
    with pytest.raises(ValidationError, match=message):
        run(
            g.insert.sync({"z.md": "ann KNOWS bob", **sources} if isinstance(sources, dict) else sources, folder=folder)
        )
    assert counter.calls == 0


def count_transactions(g, monkeypatch):
    """Count the transactions a graph opens from now on.

    @param g (SelfGraph): the graph.
    @param monkeypatch (pytest.MonkeyPatch): the patcher that restores the store.
    @return (list[int]): one entry per transaction.
    """
    opened, begin = [], g.store.transaction

    def transaction():
        opened.append(1)
        return begin()

    monkeypatch.setattr(g.store, "transaction", transaction)
    return opened


def test_a_sync_that_changes_nothing_still_stores_a_new_schema_once(monkeypatch):
    sources = {"a.md": "ann KNOWS bob", "b.md": "bob LIKES tea"}
    g = fresh_graph("sync-schema", extractor=CountingExtractor())
    run(g.insert.sync(sources))
    schema = {"entities": [{"name": "Thing"}], "relations": [{"type": "KNOWS"}]}
    typed = new_graph(namespace=g.namespace, extractor=CountingExtractor(), schema=schema)
    opened = count_transactions(typed, monkeypatch)
    assert statuses(run(typed.insert.sync(sources))) == {"a.md": "unchanged", "b.md": "unchanged"}
    assert len(opened) == 1
    assert new_graph(namespace=g.namespace).schema == typed.schema
    run(typed.insert.sync(sources))
    assert len(opened) == 1


LONG_NAME = "University of Texas MD Anderson Cancer Center"


@pytest.mark.parametrize("entities", [[("Organization", LONG_NAME)], [("Company", "Acme"), ("Organization", "Acme")]])
def test_a_dropped_extracted_relation_keeps_only_the_facts_of_its_entities(entities):
    people = [("Person", "Ann"), ("Person", "Bob"), ("Person", "Cy")]
    llm = extracting_llm([*people, ("Company", "Acme")], [("Ann", "WORKS_AT", "Acme"), ("Bob", "KNOWS", "Cy")])
    g = fresh_graph("sync-dropped-scope", llm=llm)
    first = run(g.insert.sync({"notes.md": "Ann works at Acme. Bob knows Cy."}))
    works = next(r.id for r in first.sources[0].result.relations if r.type == "WORKS_AT")
    target = entities[0][1]
    llm.responses = extracting_llm([*people[:1], *entities], [("Ann", "WORKS_AT", target)]).responses
    for _ in range(2):
        edited = run(g.insert.sync({"notes.md": f"Ann works at {target}."}))
        assert edited.sources[0].status == "updated"
        assert [r.id for r in run(g.relations.list()).items] == [works]
    llm.responses = extracting_llm(people[:1]).responses
    gone = run(g.insert.sync({"notes.md": "Ann."}))
    assert gone.sources[0].source_diff.retired == [works]
    assert run(g.relations.list()).items == []


def test_a_dropped_extracted_decision_keeps_the_facts_of_its_steps():
    from selfgraph.extraction.extractor import _DecisionsOut, _DecOut, _StepOut

    people = [("Person", "Ann"), ("Service", "Billing"), ("Technology", "Postgres")]
    llm = extracting_llm([*people, ("Person", "Bob"), ("Person", "Cy")], [("Bob", "KNOWS", "Cy")])

    def decide(rationale):
        step = _StepOut(from_name="Billing", type="USES", to_name="Postgres")
        dec = _DecOut(title="Move billing", actor_name="Ann", rationale=rationale, steps=[step])
        return _DecisionsOut(decisions=[dec])

    llm.responses["_DecisionsOut"] = decide("Cheaper.")
    g = fresh_graph("sync-dropped-decision", llm=llm)
    first = run(g.insert.sync({"notes.md": "Ann moved Billing to Postgres. Cheaper. Bob knows Cy."}))
    uses = next(r.id for r in first.sources[0].result.relations if r.type == "USES")
    llm.responses = {**extracting_llm(people).responses, "_DecisionsOut": decide("Cheaper.\x1bFaster.")}
    edited = run(g.insert.sync({"notes.md": "Ann moved Billing to Postgres. Cheaper. Faster."}))
    assert edited.sources[0].status == "updated"
    assert [r.id for r in run(g.relations.list()).items] == [uses]
