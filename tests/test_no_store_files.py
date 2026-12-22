import json
import re
from pathlib import Path

import pytest

TESTS = Path(__file__).parent
LISTED = (TESTS / "no_store_files.txt").read_text().split()
STORE_NAMES = re.compile(
    r"TEST_STORE|SELFGRAPH_TEST|skip_without|skip_unless|KUZU_PATH|SQLITE_PATH|\bSQLITE\b|\bKUZU\b|\bLADYBUG\b"
    r"|\bHYDRADB\b|NEO4J|CYPHER_URI|FALKOR|HYDRADB_URI|EmbeddedStore|make_store|fresh_graph|_wipe_store"
)


@pytest.mark.parametrize("path", LISTED)
def test_a_file_backend_jobs_skip_never_names_the_test_store(path):
    source = (TESTS.parent / path).read_text()
    assert STORE_NAMES.findall(source) == []


def test_the_no_store_list_is_sorted_and_unique():
    assert sorted(set(LISTED)) == LISTED


def test_recorded_durations_name_collected_files():
    names = {nodeid.split("::")[0] for path in TESTS.glob("durations*.json") for nodeid in json.loads(path.read_text())}
    assert sorted(name for name in names if not (TESTS.parent / name).exists()) == []
