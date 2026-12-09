from selfgraph._cypher_guard import timeout_ms


def test_timeout_ms_clamps_a_timeout_too_large_for_milliseconds():
    assert timeout_ms(1e306) == 2**53 - 1
    assert timeout_ms(0.0001) == 1
    assert timeout_ms(0.3) == 300
