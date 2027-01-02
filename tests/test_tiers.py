import json
from pathlib import Path

import pytest
from helpers import (
    ANN_ACME_GLOBEX,
    FakeLLM,
    Judge,
    cli,
    extracting_llm,
    fresh_graph,
    kuzu_main,
    mcp_session,
    new_graph,
    run,
    store_settings,
    utc,
    works_at,
)

from selfgraph import ExtractionError, LLMConfig, Schema, SelfGraph, StoreError, ValidationError, ids
from selfgraph._embedding_cache import EmbeddingCache
from selfgraph.contradiction import _line
from selfgraph.retrieval import _format_props
from selfgraph.runtime import build_graph
from selfgraph.terms import schema_forms, stem

ACME = ids.relation_id("person:ann", "WORKS_AT", "company:acme")
STEM_PAIRS = json.loads((Path(__file__).parent / "fixtures" / "stem_cases.json").read_text(encoding="utf-8"))
GLOBEX = ids.relation_id("person:ann", "WORKS_AT", "company:globex")


TERMS = {
    "entities": [
        {
            "name": "Company",
            "synonyms": ["employer", "firm"],
            "certified": True,
            "definitions": [{"name": "headcount", "expression": "count(Person)", "synonyms": ["staff size"]}],
        },
        {"name": "Person", "aliases": ["user"]},
    ],
    "relations": [{"type": "WORKS_AT", "synonyms": ["employed by"]}],
}


class Embedder:
    def __init__(self):
        self.calls = []

    async def embed(self, texts):
        self.calls.append(list(texts))
        return [[1.0, 0.0] if "feline" in t or "Cat" in t else [0.0, 1.0] for t in texts]


def test_llm_tasks_route_enabled_passes_and_skip_disabled_passes():
    default = FakeLLM()
    entities = extracting_llm([("Person", "Ann")])
    g = fresh_graph(
        llm=default,
        llm_tasks={
            "entities": {"model": entities},
            "relations": {"enabled": False},
            "preferences": {"enabled": False},
        },
    )
    assert [entity.name for entity in run(g.insert.text("Ann is here.")).entities] == ["Ann"]
    assert [name for name, *_ in entities.calls] == ["_EntitiesOut"]
    assert [name for name, *_ in default.calls] == ["_DecisionsOut"]


def test_llm_extraction_with_every_pass_disabled_is_refused():
    tasks = {name: {"enabled": False} for name in ("entities", "relations", "preferences", "decisions")}
    with pytest.raises(ValidationError, match="disables every extraction pass") as caught:
        fresh_graph(llm=FakeLLM(), llm_tasks=tasks)
    assert (caught.value.code, caught.value.field) == ("invalid_setting", "llm_tasks")
    assert fresh_graph(llm=FakeLLM(), llm_tasks=tasks, extraction="regex").tiers["extraction"] == "regex"


def test_llm_tasks_route_judge_and_resolution_overrides():
    default = FakeLLM()
    judge = Judge()
    resolver = FakeLLM({"_SameEntity": {"same": True}})
    g = fresh_graph(
        llm=default,
        resolver="llm",
        llm_tasks={"resolution": {"model": resolver}, "contradiction": {"enabled": True, "model": judge}},
    )
    run(
        g.insert.facts(
            {
                "entities": [*ANN_ACME_GLOBEX, {"type": "Person", "name": "John Smith"}],
                "relations": [works_at("acme", 2020)],
            }
        )
    )
    result = run(
        g.insert.facts(
            {"entities": [{"type": "Person", "name": "Jon Smyth"}], "relations": [works_at("globex", 2022)]},
            resolver="llm",
        )
    )
    assert [merge.reason for merge in result.merges] == ["llm"]
    assert len(resolver.calls) == len(judge.prompts) == 1
    assert [rel.id for rel in run(g.relations.list()).items] == [GLOBEX]
    assert default.calls == []


def test_llm_tasks_set_max_tokens_and_inherit_the_graph_value(monkeypatch):
    pytest.importorskip("instructor")
    litellm = pytest.importorskip("litellm")
    sent = {}

    async def acompletion(**kwargs):
        name = kwargs["tools"][0]["function"]["name"]
        sent[name] = kwargs["max_tokens"]
        kind = name.removesuffix("Out").lower()
        function = {"name": name, "arguments": json.dumps({kind: []})}
        message = {"role": "assistant", "tool_calls": [{"id": "t1", "type": "function", "function": function}]}
        return litellm.ModelResponse(choices=[{"index": 0, "message": message, "finish_reason": "tool_calls"}])

    monkeypatch.setattr(litellm, "acompletion", acompletion)
    tasks = {
        "entities": {"max_tokens": 4000},
        "relations": {"model": "openai/gpt-4o"},
        "contradiction": {"enabled": True, "max_tokens": 300},
    }
    g = fresh_graph(llm=LLMConfig(provider="openai", model="gpt-4o-mini", max_tokens=1000), llm_tasks=tasks)
    run(g.insert.text("Ann works at Acme."))
    assert sent == {"EntitiesOut": 4000, "RelationsOut": 1000, "PreferencesOut": 1000, "DecisionsOut": 1000}
    assert (g._judge_llm.max_tokens, g._resolver_llm.max_tokens) == (300, 1000)
    sent.clear()
    run(fresh_graph(llm="openai/gpt-4o-mini").insert.text("Ann works at Acme."))
    assert set(sent.values()) == {8192}
    with pytest.raises(ValidationError) as caught:
        fresh_graph(llm=FakeLLM(), llm_tasks={"entities": {"max_tokens": 10}})
    assert (caught.value.code, caught.value.field) == ("invalid_setting", "llm_tasks.entities.max_tokens")


def test_llm_tasks_shorthand_builds_a_batched_embedder(monkeypatch):
    import sys
    from types import SimpleNamespace

    from selfgraph import build_embedder

    calls = []

    async def embed(*, model, input, **kwargs):
        calls.append((model, input))
        return SimpleNamespace(data=[{"index": 1, "embedding": [2]}, {"index": 0, "embedding": [1]}])

    monkeypatch.setitem(sys.modules, "litellm", SimpleNamespace(provider_list=["provider"], aembedding=embed))
    assert run(build_embedder("provider/vector-model").embed(["a", "b"])) == [[1], [2]]
    assert calls == [("provider/vector-model", ["a", "b"])]


def test_llm_tasks_are_applied_by_cli_and_mcp(monkeypatch, capsys, tmp_path):
    tasks = '{"resolution":{"enabled":false}}'
    monkeypatch.setenv("SELFGRAPH_RESOLVER", "llm")
    assert kuzu_main(tmp_path, "--llm-tasks", tasks, "init") == 0
    capsys.readouterr()
    monkeypatch.setenv("SELFGRAPH_LLM_TASKS", tasks)
    with mcp_session(resolver="llm", llm_tasks=tasks) as server:
        assert run(server.create_entity("Ann", "Person"))["name"] == "Ann"


def test_llm_task_models_inherit_the_graph_key_and_base_url_for_the_same_provider(monkeypatch):
    pytest.importorskip("instructor")
    litellm = pytest.importorskip("litellm")
    sent = {}

    async def acompletion(**kwargs):
        sent[kwargs["model"]] = (kwargs.get("api_key"), kwargs.get("api_base"))
        raise RuntimeError("stop")

    monkeypatch.setattr(litellm, "acompletion", acompletion)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    g = fresh_graph(
        llm={"provider": "openai", "model": "gpt-4o-mini", "api_key": "sk-graph", "base_url": "http://127.0.0.1:9/v1"},
        llm_tasks={
            "entities": {"model": "openai/small"},
            "relations": {"model": {"provider": "openai", "model": "big", "api_key": "sk-task"}},
            "preferences": {"model": "anthropic/claude-x"},
            "decisions": {"model": {"provider": "OpenAI", "model": "own", "base_url": "http://127.0.0.1:8/v1"}},
        },
    )
    with pytest.raises(ExtractionError):
        run(g.insert.text("Ada Lovelace met Charles Babbage."))
    assert sent == {
        "openai/small": ("sk-graph", "http://127.0.0.1:9/v1"),
        "openai/big": ("sk-task", "http://127.0.0.1:9/v1"),
        "anthropic/claude-x": (None, None),
        "OpenAI/own": ("sk-graph", "http://127.0.0.1:8/v1"),
    }


def test_a_task_model_without_a_provider_is_rejected():
    pytest.importorskip("instructor")
    pytest.importorskip("litellm")
    llm = {"provider": "openai", "model": "gpt-4o-mini", "api_key": "sk-graph"}
    with pytest.raises(ValidationError) as raised:
        g = fresh_graph(llm=llm, llm_tasks={"entities": {"model": {"model": "small"}}})
        run(g.insert.text("Ada met Bob."))
    assert (raised.value.code, raised.value.field) == ("invalid_argument", "provider")


def test_levels_set_every_default_and_reject_unknown_names(monkeypatch):
    monkeypatch.setattr("selfgraph.extraction.basic._nlp", lambda: None)
    assert fresh_graph("tier").tiers == {
        "level": "balanced",
        "max_tier": "max",
        "extraction": "regex",
        "resolution": "default",
        "contradiction": "warn",
        "seeds": "bm25",
        "traversal": "bfs",
        "rerank": "off",
    }
    light = fresh_graph("tier", level="light").tiers
    assert (light["extraction"], light["resolution"], light["seeds"]) == ("regex", "exact", "bm25")
    top = fresh_graph("tier", level="max", llm=Judge()).tiers
    assert (top["extraction"], top["resolution"], top["contradiction"]) == ("llm", "llm", "llm")
    assert (top["seeds"], top["traversal"]) == ("bm25", "ppr")
    assert fresh_graph("tier", level="max", llm=Judge(), embedder=Embedder()).tiers["seeds"] == "embeddings"
    with pytest.raises(ValidationError, match="level must be one of light, balanced, max"):
        fresh_graph("tier", level="heavy")
    with pytest.raises(ValidationError, match="level 'max' needs an LLM"):
        fresh_graph("tier", level="max")
    with pytest.raises(ValidationError, match="contradiction 'llm' needs an LLM"):
        fresh_graph("tier", contradiction="llm")
    with pytest.raises(ValidationError, match="seeds 'embeddings' needs an embedder"):
        fresh_graph("tier", seeds="embeddings")


def test_extraction_off_stores_passages_only_and_a_sync_can_extract_them_later():
    texts = {"a": "Ann works at Acme in Paris.", "b": "The invoice retry policy changed."}
    g = fresh_graph("tier", llm=Judge(), extraction="off")
    assert g.tiers["extraction"] == "off"
    results = [run(g.insert.text(text, source_id=source)) for source, text in texts.items()]
    assert [(r.tiers["extraction"], r.entities, r.relations, r.warnings) for r in results] == [("off", [], [], [])] * 2
    assert run(g.entities.list()).items == []
    assert [h.passage.source_id for h in run(g.search("Ann Paris")).hits] == ["a"]
    assert "invoice retry policy" in run(g.retrieve("What is the retry policy?")).context
    given = {"entities": [{"type": "Person", "name": "Bob"}]}
    assert [e.id for e in run(g.insert.text("Bob is here.", source_id="c", facts=given)).entities] == ["person:bob"]
    assert [s.status for s in run(g.insert.sync(texts)).sources] == ["unchanged", "unchanged"]
    later = SelfGraph(store=g.store, namespace=g.namespace, extraction="regex")
    synced = run(later.insert.sync(texts))
    assert [s.status for s in synced.sources] == ["updated", "updated"]
    assert "tier 'off'" in next(w.message for w in synced.warnings if w.code == "extraction_settings_changed")
    assert {"Ann", "Acme"} <= {e.name for e in run(later.entities.list()).items}


@pytest.mark.parametrize("reverse", [False, True])
def test_retrieval_and_judge_render_properties_in_shared_key_order(reverse):
    judge = Judge(retire=())
    g = fresh_graph("tier", llm=judge, extraction="regex", contradiction="llm")
    items = [("role", "author"), ("2", "b"), ("10", "c"), ("\U00010000", "astral"), ("\ue000", "bmp")]
    properties = dict(reversed(items) if reverse else items)
    run(g.insert.facts({"entities": ANN_ACME_GLOBEX}))
    for company, year in (("acme", 2020), ("globex", 2022)):
        run(g.insert.facts({"relations": [{**works_at(company, year), "properties": properties}]}))
    rendered = "{10=c, 2=b, role=author, \ue000=bmp, \U00010000=astral}"
    assert _format_props(properties) == rendered
    assert _line("WORKS_AT", "Ann", "Globex", properties) == f"Ann -[WORKS_AT]-> Globex {rendered}"
    assert len(judge.prompts) == 1
    assert f"New fact: Ann -[WORKS_AT]-> Globex {rendered}\n" in judge.prompts[0]
    assert f"1. Ann -[WORKS_AT]-> Acme {rendered}\n" in judge.prompts[0]
    context = run(g.retrieve("Ann")).context
    for company in ("Acme", "Globex"):
        assert f"GRAPH [unsourced] | Ann -[WORKS_AT]-> {company} {rendered}" in context


def test_llm_judged_contradiction_retires_an_older_fact_without_a_schema():
    judge = Judge()
    g = fresh_graph("tier", llm=judge, extraction="regex", contradiction="llm")
    run(g.insert.facts({"entities": ANN_ACME_GLOBEX, "relations": [works_at("acme", 2020)]}))
    assert judge.prompts == []
    res = run(g.insert.facts({"relations": [works_at("globex", 2022)]}))
    assert res.tiers["contradiction"] == "llm"
    assert [w.code for w in res.warnings] == ["relation_superseded"]
    assert "New fact: Ann -[WORKS_AT]-> Globex" in judge.prompts[0]
    assert "1. Ann -[WORKS_AT]-> Acme" in judge.prompts[0]
    assert [r.id for r in run(g.relations.list(from_entity="person:ann")).items] == [GLOBEX]
    old = run(g.relations.versions(ACME))[-1]
    assert (old.is_current, old.invalidated_by, old.invalidated_at) == (False, GLOBEX, utc(2022))
    assert old.invalidated_reason == "judge"
    past = run(g.retrieve("Ann", as_of="2021-06-01"))
    assert [r.id for r in past.subgraph.relations] == [ACME]


def test_llm_judge_excludes_unchanged_relations_in_a_mixed_batch():
    judge = Judge()
    g = fresh_graph("tier", llm=judge, extraction="regex", contradiction="llm")
    both = [works_at("acme", 2020), works_at("globex", 2022)]
    run(g.insert.facts({"entities": ANN_ACME_GLOBEX, "relations": both}))
    assert run(g.insert.facts({"relations": both})).warnings == []
    assert judge.prompts == []
    changed = [both[0], {**both[1], "properties": {"role": "lead"}}]
    result = run(g.insert.facts({"relations": changed}))
    assert judge.prompts == []
    assert result.warnings == []
    assert [(r.revision, r.is_current) for r in result.relations] == [(1, True), (2, True)]
    assert run(g.relations.get(ACME)).is_current
    assert run(g.relations.get(GLOBEX)).is_current
    assert run(g.insert.facts({"relations": changed})).warnings == []
    assert judge.prompts == []
    run(g.entities.create("Initech", "Company"))
    external = run(g.insert.facts({"relations": [works_at("initech", 2024)]}))
    assert len(judge.prompts) == 1
    assert "Ann -[WORKS_AT]-> Acme" in judge.prompts[0]
    assert "Ann -[WORKS_AT]-> Globex" in judge.prompts[0]
    assert [w.code for w in external.warnings] == ["relation_superseded"]
    assert len(run(g.relations.list()).items) == 2


def test_llm_judge_prompt_escapes_stored_text_and_leaves_ordinary_values_readable():
    judge = Judge(retire=())
    g = fresh_graph("tier", llm=judge, extraction="regex", contradiction="llm")
    props = {
        "bio": "tab\there",
        "city": "Zürich",
        "level": 3,
        "tags": ["a", "b"],
        "role": "staff engineer",
        "note": "a\nb" + chr(0x2028) + "c\x1b[0m" + chr(0x202E),
        "nested": ["x\ny"],
    }
    run(g.insert.facts({"entities": ANN_ACME_GLOBEX, "relations": [works_at("acme", 2020, properties=props)]}))
    run(g.insert.facts({"relations": [works_at("globex", 2022)]}))
    fact = (
        "1. Ann -[WORKS_AT]-> Acme {bio=tab\there, city=Zürich, level=3, nested=['x\\ny'], "
        "note=a\\nb\\nc\\u001b[0m\\u202e, role=staff engineer, tags=['a', 'b']}"
    )
    assert judge.prompts == [
        "New fact: Ann -[WORKS_AT]-> Globex\nOlder facts:\n"
        + fact
        + "\nWhich older facts, by number, are no longer true now that the new fact holds?"
    ]


def test_llm_judge_leaves_cardinality_types_to_the_schema_rule_and_judges_other_types():
    judge = Judge()
    spec = {"relations": [{"type": "WORKS_AT", "from": {"max_count": 1}}]}
    g = fresh_graph("tier", llm=judge, extraction="regex", contradiction="llm", schema=spec)
    run(g.insert.facts({"entities": ANN_ACME_GLOBEX, "relations": [works_at("acme", 2020)]}))
    res = run(g.insert.facts({"relations": [works_at("globex", 2022)]}))
    assert [w.code for w in res.warnings] == ["relation_superseded"] and judge.prompts == []
    likes = {"from_entity": "person:ann", "type": "LIKES", "to_entity": "company:acme"}
    run(g.insert.facts({"relations": [likes]}))
    rel = run(g.relations.create("person:ann", "DISLIKES", "company:acme"))
    assert "1. Ann -[LIKES]-> Acme" in judge.prompts[0]
    assert [r.type for r in run(g.relations.list(to_entity="company:acme")).items] == ["DISLIKES"]
    assert (
        run(g.relations.versions(ids.relation_id("person:ann", "LIKES", "company:acme")))[-1].invalidated_by == rel.id
    )


def test_a_schema_only_shared_synonym_lists_every_definition_it_names():
    schema = {
        "entities": [
            {
                "name": "Employee",
                "definitions": [{"name": "status", "expression": "a", "synonyms": ["state"], "certified": True}],
            },
            {
                "name": "Project",
                "definitions": [{"name": "phase", "expression": "b", "synonyms": ["state"], "certified": False}],
            },
            {"name": "Person"},
        ]
    }
    assert schema_forms(Schema.model_validate(schema))["definition"]["state"] == [("status", True), ("phase", False)]
    g = fresh_graph("tier", schema=schema)
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Alice"}]}))
    report = run(g.check_answerable("state"))
    assert [(t.status, t.matches, t.certified) for t in report.terms] == [("schema_only", ["phase", "status"], True)]


@pytest.mark.parametrize("certified_first", [True, False])
def test_a_definition_declared_twice_by_one_type_keeps_both_declarations(certified_first):
    declarations = [
        {"name": "status", "expression": "a", "synonyms": ["payroll marker"], "certified": True},
        {"name": "status", "expression": "b", "synonyms": ["staff metric"]},
    ]
    schema = {
        "entities": [
            {"name": "Employee", "definitions": declarations if certified_first else declarations[::-1]},
            {"name": "Person"},
        ]
    }
    g = fresh_graph("tier", schema=schema)
    run(g.insert.facts({"entities": [{"type": "Employee", "name": "Alice"}, {"type": "Person", "name": "Bob"}]}))
    for term in ("payroll marker", "staff metric"):
        report = run(g.check_answerable(term, terms=[term]))
        assert [(t.status, t.matches, t.certified) for t in report.terms] == [("definition", ["status"], True)]
        assert [seed.id for seed in run(g.retrieve(term, depth=0)).seeds] == ["employee:alice"]


def test_check_answerable_keeps_wont_and_cant_whole():
    g = fresh_graph("tier")
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Ann"}]}))
    assert [t.term for t in run(g.check_answerable("Why can't Ann stay?")).terms] == ["can't", "ann", "stay"]
    assert [t.term for t in run(g.check_answerable("Won’t Ann stay?")).terms] == ["won't", "ann", "stay"]


def test_stem_keeps_the_s_of_singulars_in_us_is_and_as_and_matches_their_es_plurals():
    assert [[word, stem(word)] for word, _ in STEM_PAIRS] == STEM_PAIRS
    assert [singular for _, singular in STEM_PAIRS if stem(singular) != singular] == []
    tables = [
        "diagnosis",
        "campus",
        "virus",
        "alias",
        "canvas",
        "bonuses",
        "analyses",
        "order_statuses",
        "menus",
        "excuses",
        "warehouses",
    ]
    assert [e.name for e in Schema.from_tables([{"name": t} for t in tables]).entities] == [
        "Diagnosis",
        "Campus",
        "Virus",
        "Alias",
        "Canvas",
        "Bonus",
        "Analysis",
        "OrderStatus",
        "Menu",
        "Excuse",
        "Warehouse",
    ]


def test_stem_singularizes_es_plurals_and_keeps_status_and_analysis():
    singular = {
        "addresses": "address",
        "boxes": "box",
        "dishes": "dish",
        "batches": "batch",
        "branches": "branch",
        "coaches": "coach",
        "beaches": "beach",
        "speeches": "speech",
        "couches": "couch",
        "caches": "cache",
        "quiches": "quiche",
        "douches": "douche",
        "statuses": "status",
        "buses": "bus",
        "movies": "movie",
        "cookies": "cookie",
        "quizzes": "quiz",
        "heroes": "hero",
        "potatoes": "potato",
        "axes": "axe",
        "shoes": "shoe",
        "buzzes": "buzz",
        "waltzes": "waltz",
        "menus": "menu",
        "excuses": "excuse",
        "abuses": "abuse",
        "status": "status",
        "analysis": "analysis",
        "class": "class",
    }
    assert {word: stem(word) for word in singular} == singular
    assert all(stem(word) == word for word in singular.values())
    tables = [
        "addresses",
        "order_status",
        "tax_classes",
        "batches",
        "analysis",
        "movies",
        "cookies",
        "quizzes",
        "businesses",
        "coaches",
    ]
    assert [e.name for e in Schema.from_tables([{"name": t} for t in tables]).entities] == [
        "Address",
        "OrderStatus",
        "TaxClass",
        "Batch",
        "Analysis",
        "Movie",
        "Cookie",
        "Quiz",
        "Business",
        "Coach",
    ]
    g = fresh_graph("tier", schema={"entities": [{"name": "Address"}, {"name": "Status"}]})
    run(
        g.insert.facts({"entities": [{"type": "Address", "name": "12 Main St"}, {"type": "Status", "name": "Shipped"}]})
    )
    for question, matched in (("which addresses", "Address"), ("which statuses", "Status"), ("which status", "Status")):
        report = run(g.check_answerable(question))
        assert (report.verdict, [t.matches for t in report.terms]) == ("answerable", [[matched]])


def test_from_tables_upper_cases_first_character_like_typescript():
    assert [e.name for e in Schema.from_tables([{"name": t} for t in ["ﬂights", "ǆungla", "ß"]]).entities] == [
        "FLight",
        "Ǆungla",
        "SS",
    ]


def test_synonym_seeding_finds_entities_by_a_type_synonym():
    g = fresh_graph("tier", schema=TERMS)
    run(g.insert.facts({"entities": [{"type": "Company", "name": "Acme"}, {"type": "Person", "name": "Ann"}]}))
    found = run(g.retrieve("which employers are there"))
    assert found.tiers["seeds"] == "synonyms"
    assert [s.id for s in found.seeds] == ["company:acme"]
    assert run(g.retrieve("which employers are there", seeds="bm25")).seeds == []
    assert run(fresh_graph("tier").retrieve("which employers")).tiers["seeds"] == "bm25"


def test_embedding_seeding_fuses_with_bm25_and_embeds_each_entity_once():
    embedder = Embedder()
    g = fresh_graph("tier", embedder=embedder, seeds="embeddings")
    run(g.insert.facts({"entities": [{"type": "Animal", "name": "Cat"}, {"type": "Animal", "name": "Dog"}]}))
    found = run(g.retrieve("feline"))
    assert found.tiers["seeds"] == "embeddings"
    assert [s.id for s in found.seeds] == ["animal:cat"]
    assert run(g.retrieve("feline", seeds="bm25")).seeds == []
    calls = len(embedder.calls)
    run(g.retrieve("feline"))
    assert len(embedder.calls) == calls + 1 and embedder.calls[-1] == ["feline"]
    with pytest.raises(ValidationError, match="embedder must have an embed method"):
        fresh_graph("tier", embedder=object())


def test_embedding_seeding_stores_vectors_and_reembeds_only_changed_text():
    first = Embedder()
    g = fresh_graph("tier", embedder=first, seeds="embeddings")
    run(g.insert.facts({"entities": [{"type": "Animal", "name": "Cat"}, {"type": "Animal", "name": "Dog"}]}))
    run(g.retrieve("feline"))
    assert sorted(t for call in first.calls[1:] for t in call) == ["Cat Animal", "Dog Animal"]
    second = Embedder()
    reopened = new_graph(store=g.store, namespace=g.namespace, embedder=second, seeds="embeddings")
    assert [s.id for s in run(reopened.retrieve("feline")).seeds] == ["animal:cat"]
    assert second.calls == [["feline"]]
    run(reopened.entities.update("animal:dog", aliases=["Hound"]))
    third = Embedder()
    again = new_graph(store=g.store, namespace=g.namespace, embedder=third, seeds="embeddings")
    run(again.retrieve("feline"))
    assert third.calls == [["feline"], ["Dog Animal Hound"]]
    third.model = "other/model"
    third.calls.clear()
    run(new_graph(store=g.store, namespace=g.namespace, embedder=third, seeds="embeddings").retrieve("feline"))
    assert sorted(t for call in third.calls[1:] for t in call) == ["Cat Animal", "Dog Animal Hound"]
    run(g.entities.delete("animal:cat"))
    assert run(g.store.get_node(g.namespace, "EntityEmbedding", ids.embedding_id("animal:cat"))) is None
    assert run(g.store.get_node(g.namespace, "EntityEmbedding", ids.embedding_id("animal:dog"))) is not None


def test_embedding_seeding_keeps_vectors_in_memory_when_the_store_refuses_them(monkeypatch):
    embedder = Embedder()
    g = fresh_graph("tier", embedder=embedder, seeds="embeddings")
    run(g.insert.facts({"entities": [{"type": "Animal", "name": "Cat"}]}))

    refused = []

    async def refuse(ns, label, rows, **kwargs):
        refused.append(label)
        raise StoreError("refused", code="read_only_store")

    monkeypatch.setattr(g.store, "upsert_nodes", refuse)
    assert [s.id for s in run(g.retrieve("feline")).seeds] == ["animal:cat"]
    assert [s.id for s in run(g.retrieve("feline")).seeds] == ["animal:cat"]
    assert embedder.calls == [["feline"], ["Cat Animal"], ["feline"]]
    assert refused == ["EntityEmbedding"]


def test_embedding_cache_charge_for_a_fixed_entry():
    cache = EmbeddingCache()
    cache.put(("cache_repro", "item:00042"), "f" * 24, [0.0] * 1536, evict=True)
    assert cache.bytes_used == 12724


@pytest.mark.parametrize(("budget", "stored_count"), [(4096, 2), (1024, 3)])
def test_embedding_cache_evicts_by_bytes_and_reuses_stored_vectors(monkeypatch, budget, stored_count):
    class WideEmbedder(Embedder):
        async def embed(self, texts):
            self.calls.append(list(texts))
            return [
                [1.0, 0.0] + [0.0] * 254 if text in ("feline", "Cat Animal") else [0.5, 1.0] + [0.0] * 254
                for text in texts
            ]

    embedder = WideEmbedder()
    g = fresh_graph("tier", embedder=embedder, seeds="embeddings")
    g._embeddings = EmbeddingCache(budget)
    run(g.insert.facts({"entities": [{"type": "Animal", "name": name} for name in ("Cat", "Dog", "Owl")]}))
    before = run(g.retrieve("feline", depth=0, k=3))

    assert [seed.id for seed in before.seeds] == ["animal:cat", "animal:dog", "animal:owl"]
    assert len(g._embeddings) == 3 - stored_count
    assert g._embeddings.bytes_used <= budget

    match_nodes = g.store.match_nodes
    reads = []

    async def record_embeddings(ns, label, **options):
        rows = await match_nodes(ns, label, **options)
        if label == "EntityEmbedding":
            reads.extend(row["entity_id"] for row in rows)
        return rows

    monkeypatch.setattr(g.store, "match_nodes", record_embeddings)
    for _ in range(2):
        reads.clear()
        embedder.calls.clear()
        assert run(g.retrieve("feline", depth=0, k=3)).seeds == before.seeds
        assert embedder.calls == [["feline"]]
        assert len(set(reads)) == stored_count
        assert g._embeddings.bytes_used <= budget


def test_embedding_seeding_rejects_mismatched_dimensions_and_can_retry():
    class ChangingEmbedder:
        valid = False

        async def embed(self, texts):
            return [[1.0, 0.0] if self.valid or text == "unrelated" else [1.0] for text in texts]

    embedder = ChangingEmbedder()
    g = fresh_graph("tier", embedder=embedder, seeds="embeddings")
    run(g.insert.facts({"entities": [{"type": "Thing", "name": "Match"}]}))
    with pytest.raises(ValidationError, match="embedding vectors must have the same dimensions"):
        run(g.retrieve("unrelated"))
    assert not g._embeddings
    embedder.valid = True
    assert [seed.id for seed in run(g.retrieve("unrelated")).seeds] == ["thing:match"]


@pytest.mark.parametrize(
    "reference, shown",
    [
        ({"table": "users"}, "{'table': 'users'}"),
        (["users"], "['users']"),
    ],
)
def test_from_tables_rejects_non_string_references_with_a_validation_error(reference, shown):
    with pytest.raises(ValidationError) as exc:
        Schema.from_tables([{"name": "orders", "columns": [{"name": "user_id", "references": reference}]}])
    assert str(exc.value) == f"tables[0].columns[0].references: unknown table {shown}"


def test_from_tables_maps_only_integer_sql_types_to_integer():
    types = [
        "int",
        "INT UNSIGNED",
        "hugeint",
        "point",
        "interval",
        "int4range",
        "integer[]",
        "_int8",
        "ARRAY",
        "tstzrange",
        "map<string,int>",
        "MAP(VARCHAR, DOUBLE)",
        "struct<id: bigint, ok: boolean>",
        "ROW(created_at timestamp)",
        "Tuple(String, Int64)",
        "List (Int64)",
    ]
    schema = Schema.from_tables([{"name": "t", "columns": [{"name": f"c{i}", "type": t} for i, t in enumerate(types)]}])
    assert [p.type for p in schema.entities[0].properties] == ["integer"] * 3 + ["string"] * 13


def test_cli_mcp_and_settings_carry_the_level(capsys):
    g = fresh_graph("tier")
    run(g.insert.facts({"entities": [{"type": "Company", "name": "Acme"}]}))
    found = cli(g, ["retrieve", "Acme", "--seeds", "bm25", "--rerank", "lexical"], capsys)
    assert found["tiers"] == {"seeds": "bm25", "traversal": "bfs", "rerank": "lexical"}
    light = build_graph(store_settings(level="light"))
    assert light.tiers["resolution"] == "exact"
    run(light.close())
    capped = build_graph(store_settings(max_tier="light", resolver="fuzzy"))
    assert capped.tiers["resolution"] == "exact"
    run(capped.close())
    with pytest.raises(ValidationError, match="level must be one of"):
        build_graph(store_settings(level="huge"))
    with mcp_session("tier", level="light") as srv:
        run(srv.create_entity("Acme", "Company"))
        found = run(srv.retrieve("Acme", rerank="lexical"))
        assert found["tiers"] == {"seeds": "bm25", "traversal": "bfs", "rerank": "lexical"}
