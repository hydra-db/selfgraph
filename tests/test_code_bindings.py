from importlib import resources

from selfgraph.code._languages import LANGUAGES, tables
from selfgraph.code._model import SourceFile
from selfgraph.code._parse import available, parse_file


def test_every_language_with_resolution_queries_loads_and_compiles_them():
    for language in LANGUAGES:
        names = tables(language).get("resolve", {}).get("queries", [])
        if not names or not available(language):
            continue
        for name in names:
            owner, _, file = name.rpartition("/")
            found = (
                resources.files(LANGUAGES[owner]["grammar"]["module"]).joinpath("queries", file)
                if owner
                else resources.files("selfgraph.code").joinpath("queries", file + ".scm")
            )
            assert found.is_file(), (language, name)
        assert parse_file(SourceFile(0, "m", "m", language, "")).bindings == [], language
