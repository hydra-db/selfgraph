import json
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

import selfgraph

PROBE = """
import json, re, sys
original = re.compile
large = []
def counting(pattern, flags=0):
    if len(pattern) > 2000:
        large.append(len(pattern))
    return original(pattern, flags)
re.compile = counting
import {module}
basic = "selfgraph.extraction.basic" in sys.modules
import selfgraph
from selfgraph.extraction import NERExtractor
from selfgraph.extraction.basic import NERExtractor as Basic
ner = selfgraph.NERExtractor is NERExtractor is Basic and "NERExtractor" in dir(selfgraph) and "NERExtractor" in dir(selfgraph.extraction)
print(json.dumps({{"basic": basic, "large": large, "ner": ner}}))
"""

IMPORT_BUDGET_MS = 6000
LOADED_PACKAGES = {"annotated_types", "pydantic", "pydantic_core", "typing_extensions", "typing_inspection"}
IMPORT_LINE = re.compile(r"import time:\s+(\d+) \|\s+\d+ \|\s+(\S+)")
TOP_LEVEL = (
    "import json, sys, selfgraph; tops = {m.split('.')[0] for m in sys.modules if not m.startswith('_')}; "
    "print(json.dumps(sorted(tops - set(sys.stdlib_module_names) - {'selfgraph'})))"
)


def _env() -> dict:
    """Build an environment that imports this checkout's selfgraph without coverage hooks.

    @return (dict): the environment for a fresh interpreter.
    """
    src = str(Path(selfgraph.__file__).resolve().parents[1])
    env = {k: v for k, v in os.environ.items() if not k.startswith(("COV_CORE_", "COVERAGE_"))}
    return {**env, "PYTHONPATH": os.pathsep.join([src, os.environ.get("PYTHONPATH", "")])}


def _import_profile() -> tuple[float, list[str]]:
    """Import selfgraph in a fresh interpreter under -X importtime.

    @return (tuple[float, list[str]]): milliseconds spent in selfgraph's own modules, and the non-stdlib top-level
        packages the import loaded.
    """
    out = subprocess.run(
        [sys.executable, "-X", "importtime", "-c", TOP_LEVEL], env=_env(), capture_output=True, text=True, check=True
    )
    own = sum(
        int(us) for us, name in IMPORT_LINE.findall(out.stderr) if name == "selfgraph" or name.startswith("selfgraph.")
    )
    return own / 1000, json.loads(out.stdout.strip().splitlines()[-1])


def _probe(module: str) -> dict:
    """Import a module in a fresh interpreter and report what the import loaded and compiled.

    @param module (str): the module to import.
    @return (dict): whether extraction.basic loaded, the lengths of the large patterns compiled, and whether
        NERExtractor still resolves to one class afterwards.
    """
    out = subprocess.run(
        [sys.executable, "-c", PROBE.format(module=module)], env=_env(), capture_output=True, text=True, check=True
    )
    return json.loads(out.stdout.strip().splitlines()[-1])


@pytest.mark.parametrize("module", ["selfgraph", "selfgraph.cli"])
def test_import_compiles_no_unicode_class_regex_and_skips_ner_extraction(module):
    assert _probe(module) == {"basic": False, "large": [], "ner": True}


def test_import_stays_within_its_time_budget_and_loads_no_optional_backend():
    runs = [_import_profile() for _ in range(3)]
    fastest = min(ms for ms, _ in runs)
    loaded = set(runs[-1][1])
    assert fastest < IMPORT_BUDGET_MS, f"selfgraph's own modules took {fastest:.0f} ms to import"
    assert loaded <= LOADED_PACKAGES, f"import selfgraph eagerly loads {sorted(loaded - LOADED_PACKAGES)}"
