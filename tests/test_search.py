import json
from pathlib import Path

import pytest
from helpers import fresh_graph, run

from selfgraph import ValidationError, retrieval

SIGNATURE = {"signature": "def chargeCard(card)", "path": "billing/cards.py"}
CODE = [
    {"id": "function:billing.chargecard", "type": "Function", "name": "chargeCard", "properties": SIGNATURE},
    {"id": "function:billing.charge_card", "type": "Function", "name": "charge_card"},
    {"id": "file:billing", "type": "File", "name": "billing/cards.py"},
]


class Reranker:
    async def score(self, query, texts):
        return [len(t) for t in texts]


def code_graph(**kwargs):
    g = fresh_graph("search", **kwargs)
    run(g.insert.facts({"entities": CODE}))
    for source in ("note", "copy"):
        run(g.insert.text("Ann charges every card on Monday.", source_id=source))
    return g


def hits(result):
    return [(h.kind, h.id, h.matched) for h in result.hits]


def test_search_folds_accents_and_finds_cjk_words():
    g = fresh_graph("search")
    none = {"entities": [], "relations": []}
    run(g.insert.text("José works at Café Münster in Zürich.", source_id="fr", facts=none))
    run(g.insert.text("安妮在阿克米公司工作。他们生产火箭。", source_id="zh", facts=none))
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Bob Café"}]}))
    for query in ("cafe", "Café", "CAFE"):
        assert [(h.kind, h.matched) for h in run(g.search(query)).hits] == [("entity", ["cafe"]), ("passage", ["cafe"])]
    for query in ("jose", "zurich", "火箭", "安妮"):
        assert [h.kind for h in run(g.search(query)).hits] == ["passage"]
    run(g.insert.facts({"entities": [{"type": "Drink", "name": "Thé"}]}))
    assert [h.id for h in run(g.search("thé")).hits] == ["drink:thé"]
    run(g.insert.text("Мой дом.", source_id="ru", facts=none))
    assert [h.kind for h in run(g.search("мой")).hits] == ["passage"]
    assert run(g.search("мои")).hits == []


def test_check_answerable_keeps_question_words_inside_words_and_covers_lone_characters():
    g = fresh_graph("search")
    passages = ["ผ้าฝ้ายราคาสองร้อยบาท", "张伟住在北京", "田中太郎は東京の会社で働いています"]
    for i, text in enumerate(passages):
        run(g.insert.text(text, source_id=f"p{i}", facts={"entities": [], "relations": []}))
    run(g.insert.facts({"entities": [{"type": "Person", "name": n} for n in ["张伟", "田中太郎", "အောင်ကျော်"]]}))
    questions = [
        "ผ้าไหมราคาเท่าไหร่",
        "อาคารไหม้เมื่อไหร่",
        "အောင်ကျော်ဘာသာဘာသင်သလဲ",
        "张伟教几何吗",
        "张伟住哪里？",
        "田中太郎はどこで働いていますか？",
    ]
    reports = [run(g.check_answerable(q)) for q in questions]
    assert [(r.verdict, [(t.term, t.status) for t in r.terms]) for r in reports] == [
        ("not_answerable", [("ผ้าไหมราคา", "missing")]),
        ("not_answerable", [("อาคารไหม้", "missing")]),
        ("partial", [("အောင်ကျော်", "entity"), ("ဘာသာဘာသင်", "missing")]),
        ("partial", [("张伟", "entity"), ("教几何", "missing")]),
        ("answerable", [("张伟", "entity"), ("住", "passage")]),
        ("answerable", [("田中太郎", "entity"), ("働", "passage")]),
    ]


def test_check_answerable_needs_lone_kanji_and_korean_syllables_to_stand_alone():
    g = fresh_graph("search")
    passages = [
        "田中太郎は銀行で働いています",
        "田中太郎の祖父は医者です",
        "田中太郎は住所を変えた",
        "민수는 집중을 좋아해요",
    ]
    for i, text in enumerate([*passages, "ひろしは学生です"]):
        run(g.insert.text(text, source_id=f"p{i}", facts={"entities": [], "relations": []}))
    run(g.insert.facts({"entities": [{"type": "Person", "name": n} for n in ["田中太郎", "민수", "ひろし"]]}))
    questions = [
        "田中太郎はどこへ行きましたか？",
        "田中太郎の父は誰ですか？",
        "田中太郎はどこに住んでいますか？",
        "민수 집 좋아해요?",
        "ひろしはどこ？",
    ]
    reports = [run(g.check_answerable(q)) for q in questions]
    assert [(r.verdict, [(t.term, t.status) for t in r.terms]) for r in reports] == [
        ("partial", [("田中太郎", "entity"), ("行", "missing")]),
        ("partial", [("田中太郎", "entity"), ("父", "missing")]),
        ("partial", [("田中太郎", "entity"), ("住", "missing")]),
        ("partial", [("민수", "entity"), ("집", "missing"), ("좋아해요", "passage")]),
        ("answerable", [("ひろし", "entity")]),
    ]
    run(g.insert.text("田中太郎は北京に行きました", source_id="p5", facts={"entities": [], "relations": []}))
    report = run(g.check_answerable(questions[0]))
    assert (report.verdict, [(t.term, t.status) for t in report.terms]) == (
        "answerable",
        [("田中太郎", "entity"), ("行", "passage")],
    )


def test_search_reranks_the_hits_on_one_scale():
    g = code_graph(reranker=Reranker())
    custom = run(g.search("charge card"))
    assert (custom.tiers["rerank"], custom.hits[0].id) == ("custom", "function:billing.chargecard")
    off, lexical = (run(g.search("Monday charges", rerank=tier)) for tier in ("off", "lexical"))
    assert lexical.tiers == {"seeds": "bm25", "rerank": "lexical"}
    assert sorted(h.id for h in lexical.hits) == sorted(h.id for h in off.hits)
    assert [h.score for h in lexical.hits] == sorted((h.score for h in lexical.hits), reverse=True)
    assert {h.id: h.score for h in lexical.hits} != {h.id: h.score for h in off.hits}


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({"query": " "}, "query cannot be empty"),
        ({"query": "a", "kinds": []}, "kinds must name at least one kind"),
        ({"query": "a", "kinds": ["edge"]}, "kinds must be entity or passage, got 'edge'"),
        ({"query": "a", "types": []}, "types must name at least one type"),
        ({"query": "a", "k": 0}, "k must be >= 1, got 0"),
    ],
)
def test_search_validates_its_arguments(kwargs, message):
    with pytest.raises(ValidationError, match=message):
        run(fresh_graph("search").search(**kwargs))


def test_duplicate_source_copies_do_not_change_passage_scores_or_order():
    g = fresh_graph("search")
    run(g.insert.text("quartz routing", source_id="routing"))
    run(g.insert.text("quartz", source_id="mineral"))
    before = run(g.search("quartz routing", kinds=["passage"]))
    for i in range(4):
        run(g.insert.text("quartz routing", source_id=f"copy-{i}"))
    after = run(g.search("quartz routing", kinds=["passage"]))
    assert [(h.passage.text, h.score) for h in after.hits] == [(h.passage.text, h.score) for h in before.hits]


def _agent_graph():
    """Load the agent benchmark schema and facts into a fresh superseding graph.

    @return (SelfGraph): the graph seeded with the agent benchmark fixture.
    """
    data = Path(__file__).resolve().parents[1] / "benchmarks" / "agent" / "data"
    g = fresh_graph("search", schema=json.loads((data / "schema.json").read_text()), contradiction="supersede")
    run(g.insert.facts(json.loads((data / "facts.json").read_text())))
    return g


def test_tuned_defaults_keep_the_q19_dependency_chain_at_budget():
    """Budget 110 retains Dockside -[DEPENDS_ON]-> Atlas Gateway so the chain from Dockside to Keyring holds."""
    res = run(
        _agent_graph().retrieve(
            "If Keyring is unavailable, which systems are affected, directly or indirectly?",
            numbered=True,
            budget_tokens=110,
        )
    )
    assert "Dockside -[DEPENDS_ON]-> Atlas Gateway" in res.context


def test_corpus_statistics_count_each_section_identity():
    """Passages that share body text under different headings count as distinct corpus documents.

    Document frequency is keyed by the scored identity, section and text together. Two bodies that are
    identical under different headings therefore contribute two documents, where two true duplicates
    contribute one, so the matched passage's score differs between the two arrangements.
    """
    same = "# Keyring\n## Export pipeline\nnightly invoice job runs."
    other = "# Atlas\n## Export pipeline\nnightly invoice job runs."
    query = "keyring atlas export pipeline invoice"

    def score(docs):
        g = fresh_graph("search")
        for body, source in docs:
            run(g.insert.text(body, source_id=source, chunking="markdown"))
        return [h.score for h in run(g.search(query, kinds=["passage"])).hits]

    assert score([(same, "a"), (same, "b")]) != score([(same, "a"), (other, "b")])


LONG_NOTE = "Ann keeps the API docs in the wiki. The key for the vault is with Bob. Linear holds the tickets. " * 5
PHRASE_NOTE = "The Linear API key is in the vault."


def _phrase_graph():
    g = fresh_graph("search")
    for i in range(8):
        run(g.insert.text(f"Note {i}. {LONG_NOTE}", source_id=f"long-{i}"))
    run(g.insert.text(PHRASE_NOTE, source_id="phrase"))
    return g


def test_a_passage_with_the_query_words_together_ranks_above_long_passages_with_them_apart():
    g = _phrase_graph()
    found = run(g.search("linear api key", kinds=["passage"])).hits
    assert found[0].passage.source_id == "phrase"
    assert found[0].score > found[1].score
    assert run(g.search("api docs wiki", kinds=["passage"])).hits[0].passage.source_id.startswith("long-")
    assert PHRASE_NOTE in run(g.retrieve("where is the linear api key")).context


def test_phrase_bonus_needs_the_words_next_to_each_other_in_one_sentence_as_written():
    g = fresh_graph("search")
    texts = {
        "phrase": "Rotate the API key monthly.",
        "break": "API. Key rotation.",
        "ordered": "API key rotation.",
        "reversed": "Rotation API key.",
        "camel": "apiKey unrelated vaultToken.",
        "twin": "vaultToken unrelated apiKey.",
    }
    for source, text in texts.items():
        run(g.insert.text(text, source_id=source))

    def scores(query):
        return {h.passage.source_id: h.score for h in run(g.search(query, kinds=["passage"])).hits}

    assert scores("api key")["phrase"] > scores("api key")["break"]
    camel = scores("apiKey rotation")
    assert camel["ordered"] > camel["reversed"]
    split = fresh_graph("search")
    run(split.insert.text("api key rotation.", source_id="b"))
    run(split.insert.text("rotation api key.", source_id="a"))
    assert run(split.retrieve("apiKey rotation")).context.splitlines()[0] == "SOURCE | api key rotation."
    vault = scores("key vault")
    assert vault["camel"] == vault["twin"]
    run(g.insert.text("alpha\u00adBeta notes.", source_id="soft"))
    found = run(g.search("alpha beta", kinds=["passage"])).hits
    assert [(h.passage.source_id, h.matched) for h in found] == [("soft", ["alpha", "beta"])]


def test_search_and_retrieve_tokenize_each_passage_once(monkeypatch):
    g = fresh_graph("search")
    texts = ["Ann charges every card on Monday.", "Bob paints murals in Zurich on Fridays."]
    for i, text in enumerate(texts):
        run(g.insert.text(text, source_id=f"s{i}"))
    retrieval._passage_docs.clear()
    first = run(g.search("charge card", kinds=["passage"]))
    cached = dict(retrieval._passage_docs)
    tokenized, collected = [], []
    real, collect = retrieval._token_list, retrieval._collect_passages

    async def spy(*args):
        collected.append(await collect(*args))
        return collected[-1]

    monkeypatch.setattr(retrieval, "_token_list", lambda text: tokenized.append(text) or real(text))
    monkeypatch.setattr(retrieval, "_collect_passages", spy)
    assert run(g.search("charge card", kinds=["passage"])) == first
    assert "Ann charges every card" in run(g.retrieve("Ann charges card")).context
    assert [list(c) for c in collected] == [[texts[0]]]
    assert len(cached) == len(texts)
    assert all(retrieval._passage_docs[key] is doc for key, doc in cached.items())
    assert not [t for t in tokenized if any(text in t for text in texts)]
