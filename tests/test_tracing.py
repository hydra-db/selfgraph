import asyncio
import sys

import pytest
from helpers import FakeLLM, fresh_graph, run
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from selfgraph import NotFoundError, _tracing

FACTS = {
    "entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}],
    "relations": [{"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}],
}


@pytest.fixture
def spans(monkeypatch):
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    monkeypatch.setattr(trace, "get_tracer_provider", lambda: provider)
    return exporter


STEPS = {"selfgraph.open", "selfgraph.write.lock", "selfgraph.write.retry", "selfgraph.spacy.load"}


def calls(exporter):
    return [s for s in exporter.get_finished_spans() if s.name not in STEPS]


def finished(exporter):
    return [(s.name, dict(s.attributes)) for s in calls(exporter)]


def test_search_emits_a_span_with_hit_counts_and_tiers(spans):
    g = fresh_graph("trace")
    run(g.insert.facts(FACTS))
    run(g.search("Ann", kinds=["entity"]))
    assert finished(spans)[-1] == (
        "selfgraph.search",
        {
            "selfgraph.namespace": g.namespace,
            "selfgraph.hits": 1,
            "selfgraph.entities": 1,
            "selfgraph.passages": 0,
            "selfgraph.tier.seeds": "bm25",
            "selfgraph.tier.rerank": "off",
        },
    )


def test_inserts_and_reads_emit_spans_with_counts_and_tiers(spans):
    g = fresh_graph("trace")
    ns = g.namespace
    run(g.insert.facts(FACTS))
    run(g.retrieve("Ann"))
    run(g.neighbors("person:ann"))
    run(g.find_path("person:ann", "company:acme"))
    names = [name for name, _ in finished(spans)]
    assert names == ["selfgraph.insert.facts", "selfgraph.retrieve", "selfgraph.neighbors", "selfgraph.find_path"]
    (_, facts), (_, found), (_, near), (_, path) = finished(spans)
    assert facts == {
        "selfgraph.namespace": ns,
        "selfgraph.entities": 2,
        "selfgraph.relations": 1,
        "selfgraph.preferences": 0,
        "selfgraph.decisions": 0,
        "selfgraph.merges": 0,
        "selfgraph.warnings": 0,
        "selfgraph.tier.resolution": "default",
        "selfgraph.tier.contradiction": "warn",
    }
    assert found == {
        "selfgraph.namespace": ns,
        "selfgraph.seeds": 1,
        "selfgraph.entities": 2,
        "selfgraph.relations": 1,
        "selfgraph.hubs": 0,
        "selfgraph.truncated": False,
        "selfgraph.tier.seeds": "bm25",
        "selfgraph.tier.traversal": "bfs",
        "selfgraph.tier.rerank": "off",
    }
    assert near == {
        "selfgraph.namespace": ns,
        "selfgraph.entities": 1,
        "selfgraph.relations": 1,
        "selfgraph.truncated": False,
    }
    assert path == {"selfgraph.namespace": ns, "selfgraph.found": True, "selfgraph.steps": 1}
    assert {s.instrumentation_scope.name for s in spans.get_finished_spans()} == {"selfgraph"}


def test_text_sync_and_llm_calls_nest_without_text_in_attributes(spans):
    g = fresh_graph("trace", llm=FakeLLM())
    run(g.insert.sync({"doc": "Ann works at Acme in Paris."}))
    by_name = {s.name: s for s in spans.get_finished_spans()}
    assert by_name["selfgraph.insert.text"].parent.span_id == by_name["selfgraph.insert.sync"].context.span_id
    llm = [s for s in spans.get_finished_spans() if s.name == "selfgraph.llm"]
    assert llm and {dict(s.attributes)["selfgraph.llm.task"] for s in llm} == {"extraction"}
    assert all(s.parent.span_id == by_name["selfgraph.insert.text"].context.span_id for s in llm)
    assert dict(by_name["selfgraph.insert.sync"].attributes) == {
        "selfgraph.namespace": g.namespace,
        "selfgraph.sources": 1,
        "selfgraph.sources.added": 1,
        "selfgraph.sources.updated": 0,
        "selfgraph.sources.unchanged": 0,
        "selfgraph.sources.removed": 0,
        "selfgraph.warnings": 0,
    }
    assert dict(by_name["selfgraph.insert.text"].attributes)["selfgraph.tier.extraction"] == "llm"
    values = [v for s in spans.get_finished_spans() for v in s.attributes.values()]
    assert not any(isinstance(v, str) and ("Ann" in v or "Paris" in v) for v in values)


def test_an_error_sets_the_status_and_code(spans):
    g = fresh_graph("trace")
    with pytest.raises(NotFoundError):
        run(g.neighbors("person:nobody"))
    opened, span = spans.get_finished_spans()
    assert (opened.name, opened.status.status_code) == ("selfgraph.open", trace.StatusCode.UNSET)
    assert span.status.status_code == trace.StatusCode.ERROR
    assert span.status.description == "not_found"
    assert span.attributes["selfgraph.error.code"] == "not_found"
    assert span.attributes["error.type"] == "not_found"
    assert not span.events


def test_code_index_emits_a_span(spans, tmp_path):
    pytest.importorskip("tree_sitter_python")
    (tmp_path / "app.py").write_text("def main():\n    return 1\n")
    g = fresh_graph("trace")
    run(g.code.index(str(tmp_path)))
    (span,) = [s for s in spans.get_finished_spans() if s.name == "selfgraph.code.index"]
    assert dict(span.attributes) == {
        "selfgraph.namespace": g.namespace,
        "selfgraph.files": 1,
        "selfgraph.files.added": 1,
        "selfgraph.files.updated": 0,
        "selfgraph.files.unchanged": 0,
        "selfgraph.files.removed": 0,
        "selfgraph.skipped": 0,
        "selfgraph.warnings": 0,
    }


def test_nothing_is_traced_or_fails_without_the_api(spans, monkeypatch):
    monkeypatch.setitem(sys.modules, "opentelemetry", None)
    _tracing._api.cache_clear()
    try:
        g = fresh_graph("trace")
        run(g.insert.facts(FACTS))
        assert run(g.neighbors("person:ann")).neighbors
    finally:
        _tracing._api.cache_clear()
    assert spans.get_finished_spans() == ()


class SlowLLM:
    async def generate(self, *, system, user, output):
        await asyncio.sleep(5)


def test_a_cancelled_or_timed_out_insert_marks_its_spans_as_errors(spans):
    g = fresh_graph("trace", llm=SlowLLM())

    async def timed_out():
        await asyncio.wait_for(g.insert.text("Alice Smith works at Acme Corp."), 0.2)

    async def cancelled():
        task = asyncio.ensure_future(g.insert.text("Bob Jones works at Beta Inc."))
        await asyncio.sleep(0.2)
        task.cancel()
        await task

    for call in (timed_out, cancelled):
        spans.clear()
        with pytest.raises((asyncio.TimeoutError, asyncio.CancelledError)):
            run(call())
        names = [s.name for s in spans.get_finished_spans()]
        assert "selfgraph.insert.text" in names and "selfgraph.llm" in names
        for span in spans.get_finished_spans():
            assert span.status.status_code == trace.StatusCode.ERROR
            assert span.attributes["selfgraph.error.code"] == "internal_error"


def test_empty_reads_and_warnings_name_their_reason_and_codes(spans):
    g = fresh_graph("trace", extraction="regex")
    run(g.insert.text("Ann works at Acme."))
    run(g.retrieve("salary review"))
    run(g.search("salary review"))
    by_name = dict(finished(spans))
    assert by_name["selfgraph.insert.text"]["selfgraph.warning_codes"] == ("basic_extraction",)
    assert by_name["selfgraph.retrieve"]["selfgraph.reason"] == "no_seeds_matched"
    assert by_name["selfgraph.retrieve"]["selfgraph.truncated"] is False
    assert by_name["selfgraph.search"]["selfgraph.reason"] == "no_matches"


class NamedLLM(FakeLLM):
    model_id = "openai/gpt-4o-mini"


def test_llm_spans_name_the_provider_and_model(spans):
    run(fresh_graph("trace", llm=NamedLLM()).insert.text("Ann works at Acme."))
    llm = [dict(s.attributes) for s in spans.get_finished_spans() if s.name == "selfgraph.llm"]
    assert llm and all(a["gen_ai.provider.name"] == "openai" for a in llm)
    assert {a["gen_ai.request.model"] for a in llm} == {"gpt-4o-mini"}


def test_crud_maintenance_open_and_write_steps_have_spans(spans):
    g = fresh_graph("trace")
    run(g.entities.create(type="Person", name="Ann"))
    run(g.entities.list())
    run(g.maintenance.prune(orphaned=True, dry_run=True))
    names = [s.name for s in spans.get_finished_spans() if s.name.startswith(("selfgraph.entities", "selfgraph.maint"))]
    assert names == ["selfgraph.entities.create", "selfgraph.entities.list", "selfgraph.maintenance.prune"]
    assert dict(finished(spans))["selfgraph.entities.create"] == {"selfgraph.namespace": g.namespace}
    by_name = {s.name: s for s in spans.get_finished_spans()}
    assert by_name["selfgraph.open"].attributes["selfgraph.namespace"] == g.namespace
    assert by_name["selfgraph.write.lock"].parent.span_id == by_name["selfgraph.entities.create"].context.span_id


def test_a_retried_write_has_a_retry_span(spans, monkeypatch):
    from selfgraph import TransientError

    g = fresh_graph("trace")
    if getattr(g.store, "waits_for_writers", False):
        pytest.skip("this store waits for other writers instead of retrying")
    run(g.initialize())
    begin, failed = g.store.transaction, []

    def transaction():
        if not failed:
            failed.append(True)
            raise TransientError("busy")
        return begin()

    monkeypatch.setattr(g.store, "transaction", transaction)
    run(g.entities.create(type="Person", name="Ann"))
    retry = [dict(s.attributes) for s in spans.get_finished_spans() if s.name == "selfgraph.write.retry"]
    assert retry == [{"selfgraph.attempt": 1, "selfgraph.retry.code": "write_conflict"}]
    locks = [s for s in spans.get_finished_spans() if s.name == "selfgraph.write.lock"]
    assert [s.status.status_code for s in locks][:1] == [trace.StatusCode.ERROR]


def test_loading_spacy_has_a_span(spans, monkeypatch):
    from selfgraph.extraction import basic

    monkeypatch.setitem(sys.modules, "spacy", type(sys)("spacy"))
    sys.modules["spacy"].load = lambda name: name
    monkeypatch.setattr(basic, "_SPACY", basic._SpacyCache())
    assert basic._nlp() == "en_core_web_sm"
    assert [s.name for s in spans.get_finished_spans()] == ["selfgraph.spacy.load"]


def test_a_cli_command_has_a_root_span(spans, monkeypatch, tmp_path, capsys):
    from selfgraph.cli import main

    monkeypatch.setenv("SELFGRAPH_STORE", "sqlite")
    monkeypatch.setenv("SELFGRAPH_URI", str(tmp_path / "cli.sqlite"))
    assert main(["entity", "create", "--name", "Ann", "--type", "Person"]) == 0
    assert main(["entity", "get", "person:nobody"]) == 1
    capsys.readouterr()
    roots = [s for s in spans.get_finished_spans() if s.name == "selfgraph.cli"]
    assert [dict(s.attributes) for s in roots] == [
        {"selfgraph.command": "selfgraph entity create", "selfgraph.exit_code": 0},
        {"selfgraph.command": "selfgraph entity get", "selfgraph.exit_code": 1},
    ]
    create = next(s for s in spans.get_finished_spans() if s.name == "selfgraph.entities.create")
    assert create.parent.span_id == roots[0].context.span_id


def test_log_records_carry_the_warning_code_and_namespace(caplog):
    g = fresh_graph("trace", extraction="regex")
    with caplog.at_level("DEBUG", logger="selfgraph"):
        run(g.insert.text("Ann works at Acme."))
    fields = {(r.code, r.namespace) for r in caplog.records if r.name == "selfgraph"}
    assert ("basic_extraction", g.namespace) in fields
    assert (None, g.namespace) in fields
