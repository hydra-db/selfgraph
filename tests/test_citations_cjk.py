import time

from selfgraph import check_citations

ACQUIRED = "阿克米公司在2021年收购了环球公司。"
HQ = "環球公司の本社はパリにあります。"
THAI = "บริษัทแอคมีซื้อบริษัทโกลเบ็กซ์ในปี 2021"
EVIDENCE = [
    {"n": 1, "kind": "passage", "id": "p1", "text": ACQUIRED},
    {"n": 2, "kind": "passage", "id": "p2", "text": HQ},
    {"n": 3, "kind": "passage", "id": "p3", "text": THAI},
]


def test_chinese_answer_holds_when_it_drops_or_reorders_a_phrase_of_the_record():
    for answer in (
        "阿克米公司在2021年收购了环球公司[1]。",
        "阿克米公司收购了环球公司[1]。",
        "2021年，阿克米公司收购了环球公司[1]。",
    ):
        report = check_citations(answer, EVIDENCE)
        assert (report.ok, report.unsupported, report.uncited) == (True, [], []), answer


def test_a_wrong_year_inside_a_run_is_unsupported():
    for answer in ("阿克米公司在202年收购了环球公司[1]。", "阿克米公司在21年收购了环球公司[1]。"):
        report = check_citations(answer, EVIDENCE)
        assert report.ok is False, answer
        assert len(report.unsupported) == 1, answer


def test_a_wrong_latin_name_inside_a_run_is_unsupported():
    evidence = [{"n": 4, "kind": "passage", "id": "p4", "text": "Intellectual property: Acme收购了Globex。"}]
    assert check_citations("Acme收购了Globex[4]。", evidence).ok
    report = check_citations("Intel收购了Globex[4]。", evidence)
    assert report.ok is False
    assert len(report.unsupported) == 1


def test_japanese_answer_holds_when_it_quotes_the_end_of_the_record():
    report = check_citations("本社はパリにあります[2]。", EVIDENCE)
    assert (report.ok, report.unsupported, report.uncited) == (True, [], [])


def test_thai_answer_holds_when_it_quotes_the_start_of_the_record():
    report = check_citations("บริษัทแอคมีซื้อบริษัทโกลเบ็กซ์ [3].", EVIDENCE)
    assert (report.ok, report.unsupported, report.uncited) == (True, [], [])


def test_pieces_may_come_from_different_cited_records():
    evidence = [{"n": 1, "text": "阿克米公司在2021年"}, {"n": 2, "text": "公司收购了环球公司"}]
    assert check_citations("阿克米公司收购了环球公司[1][2]。", evidence).ok


def test_ideographic_stops_end_a_sentence_so_an_uncited_one_is_reported():
    report = check_citations("阿克米公司在2021年收购了环球公司[1]。环球公司的总部在东京。", EVIDENCE)
    assert (report.ok, report.uncited, report.unsupported) == (False, ["环球公司的总部在东京。"], [])
    for stop in "！？":
        report = check_citations(f"阿克米公司收购了环球公司[1]{stop}环球公司的总部在东京{stop}", EVIDENCE)
        assert report.uncited == [f"环球公司的总部在东京{stop}"], stop


def test_a_marker_after_the_stop_stays_with_its_sentence():
    report = check_citations("阿克米公司收购了环球公司。[1]环球公司的总部在东京。[1]", EVIDENCE)
    assert [u.sentence for u in report.unsupported] == ["环球公司的总部在东京。[1]"]
    assert report.uncited == []


def test_a_false_chinese_claim_is_unsupported_beside_a_true_one():
    report = check_citations("阿克米公司收购了环球公司[1]。阿克米公司收购了苹果公司[1]。", EVIDENCE)
    assert [(u.sentence, u.missing) for u in report.unsupported] == [
        ("阿克米公司收购了苹果公司[1]。", ["阿克米公司收购了苹果公司"])
    ]
    assert report.ok is False


def test_a_false_japanese_claim_is_unsupported_beside_a_true_one():
    report = check_citations("本社はパリにあります[2]。本社はロンドンにあります[2]。", EVIDENCE)
    assert [(u.sentence, u.missing) for u in report.unsupported] == [
        ("本社はロンドンにあります[2]。", ["本社はロンドンにあります"])
    ]


def test_a_false_thai_claim_is_unsupported_beside_a_true_one():
    report = check_citations("บริษัทแอคมีซื้อบริษัทโกลเบ็กซ์ [3]. บริษัทแอคมีซื้อบริษัทแอปเปิล [3].", EVIDENCE)
    assert [(u.sentence, u.missing) for u in report.unsupported] == [
        ("บริษัทแอคมีซื้อบริษัทแอปเปิล [3].", ["บริษัทแอคมีซื้อบริษัทแอปเปิล"])
    ]


def test_a_particle_the_record_lacks_fails_even_when_the_rest_is_held():
    report = check_citations("阿克米公司收购了环球公司[1]。阿克米公司的环球公司[1]。", EVIDENCE)
    assert [u.missing for u in report.unsupported] == [["阿克米公司的环球公司"]]


def test_a_long_unspaced_run_is_checked_in_bounded_time():
    text = ("阿克米公司在2021年收购了环球公司并且扩展了业务范围" * 200)[:4000]
    evidence = [{"n": 1, "kind": "passage", "id": "p1", "text": text}]
    start = time.monotonic()
    held = check_citations(text[2000:] + text[:1999] + "[1]。", evidence)
    lacking = check_citations(text[:3999] + "猫[1]。", evidence)
    assert time.monotonic() - start < 5
    assert (held.ok, lacking.ok) == (True, False)
