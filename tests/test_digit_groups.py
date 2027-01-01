import time

import pytest
from helpers import fresh_graph, run, utc

from selfgraph import check_citations
from selfgraph.models import Entity
from selfgraph.retrieval import answerability

SEPARATE = [
    ("The deal closed on 2021-03-05 [1].", "The deal closed on 2021-05-03."),
    ("The deal closed on 3/5/2021 [1].", "The deal closed on 5/3/2021."),
    ("Call 555-1234 [1].", "Call 1234-555."),
    ("The meeting starts at 10:30 [1].", "The meeting starts at 30:10."),
    ("The deal closed on 2021-03-05 [1].", "The deal closed on 2021/03/05."),
]
MERGE = [
    ("The deal closed on 2021-03-05 [1].", "The deal closed on 2021-03-05."),
    ("Call 555-1234 [1].", "Call 555-1234 after noon."),
    ("The meeting starts at 10:30 [1].", "The meeting starts at 10:30-11:30 on Friday."),
    ("The deal closed on 2021-03-05 [1].", "The deal closed on 2021-03-05-14."),
]


@pytest.mark.parametrize(("answer", "record"), SEPARATE)
def test_1528_check_citations_rejects_digit_groups_in_another_order_or_separator(answer, record):
    report = check_citations(answer, [{"n": 1, "text": record}])
    assert report.ok is False and len(report.unsupported) == 1


def test_1528_check_citations_accepts_the_same_digit_groups():
    verdicts = [check_citations(answer, [{"n": 1, "text": record}]).ok for answer, record in MERGE]
    assert verdicts == [True] * len(MERGE)
    assert [check_citations(a, [{"n": 1, "text": r}]).ok for a, r in SEPARATE] == [False] * len(SEPARATE)
    started = time.perf_counter()
    long = check_citations("Codes 12-12 [1].", [{"n": 1, "text": "Codes " + "-".join(["12"] * 1600)}])
    assert long.ok is True and time.perf_counter() - started < 1.0


def _entity(eid, name):
    return Entity(id=eid, type="Event", name=name, properties={}, created_at=utc(2026), updated_at=utc(2026))


def test_1528_check_answerable_keeps_a_digit_group_in_order():
    rows = [
        ("Closing 2021-05-03", "2021-03-05", "missing"),
        ("Closing 2021-05-03", "2021-05-03", "entity"),
        ("Hearing 10:30-11:30", "30:10", "missing"),
        ("Hearing 10:30-11:30", "10:30", "entity"),
        ("Call 1234-555", "555-1234", "missing"),
    ]
    statuses = [
        answerability("when", [term], [_entity("event:one", name)], [], [], None, 3).terms[0].status
        for name, term, _ in rows
    ]
    assert statuses == [status for _, _, status in rows]


def test_1528_check_answerable_keeps_a_digit_group_in_order_inside_a_passage():
    g = fresh_graph("dg")
    run(g.insert.facts({"entities": [{"type": "Company", "name": "Acme"}], "relations": []}))
    run(g.insert.text("Acme revenue was 1.2 million on 2021-05-03.", source_id="memo"))
    verdicts = [run(g.check_answerable("when", terms=["Acme", term])).verdict for term in ("2021-03-05", "2021-05-03")]
    assert verdicts == ["partial", "answerable"]


def test_1528_digit_groups_fold_dashes_and_stay_linear_on_a_long_number():
    en, nb = "From 10:30–11:30 [1].", "On 2021‑03‑05 [1]."
    assert check_citations(en, [{"n": 1, "text": "From 10:30-11:30."}]).ok is True
    assert check_citations("From 10:30-11:30 [1].", [{"n": 1, "text": "From 10:30–11:30."}]).ok is True
    assert check_citations(nb, [{"n": 1, "text": "On 2021-03-05."}]).ok is True
    assert check_citations(nb, [{"n": 1, "text": "On 2021‑05‑03."}]).ok is False
    started = time.perf_counter()
    long = check_citations("Code " + "7" * 20000 + " [1].", [{"n": 1, "text": "Code " + "7" * 20000}])
    assert long.ok is True and time.perf_counter() - started < 1.0


def test_1528_check_answerable_keeps_a_digit_group_in_order_from_the_question():
    g = fresh_graph("dgq")
    run(g.insert.facts({"entities": [{"type": "Company", "name": "Acme"}], "relations": []}))
    run(g.insert.text("The Acme deal closed on 2021-05-03.", source_id="memo"))
    verdicts = [run(g.check_answerable(f"Acme deal {date}")).verdict for date in ("2021-03-05", "2021-05-03")]
    assert verdicts == ["partial", "answerable"]
