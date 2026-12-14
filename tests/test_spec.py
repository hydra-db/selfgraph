from __future__ import annotations

import importlib.util
from pathlib import Path

from selfgraph import InsertResult

ROOT = Path(__file__).resolve().parents[1]


def _gen_spec():
    """Load scripts/gen_spec.py as a module.

    @return (ModuleType): the generator module.
    """
    spec = importlib.util.spec_from_file_location("gen_spec", ROOT / "scripts" / "gen_spec.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_insert_result_fields_are_described_and_typescript_jsdoc_is_generated_from_them(capsys):
    gen = _gen_spec()
    schema = InsertResult.model_json_schema()
    assert schema["properties"]["source_version"]["description"]
    assert all("description" in field for field in schema["$defs"]["Relation"]["properties"].values())
    assert gen.main(["--check"]) == 0, capsys.readouterr().err
    text = gen.TS_MODELS.read_text()
    drifted = text.replace("  quote: string | null;", "  quote: string | null;\n  page: number;", 1)
    drifted = drifted.replace("/** The display name. */", "/** Old text. */", 1)
    rendered, problems = gen.render_ts(drifted)
    assert problems == ["Evidence.page: only in TypeScript"]
    assert "/** Old text. */" not in rendered and "/** The display name. */" in rendered
    rendered, problems = gen.render_ts(text.replace("  placeholder: boolean;\n", "", 1))
    assert problems == ["Entity.placeholder: only in Python"]
