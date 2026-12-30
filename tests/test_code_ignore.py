import importlib.util
import io
import json
import shutil
import tarfile
import urllib.error
from pathlib import Path

from selfgraph.code._ignore import ignored, parse_rules
from selfgraph.code._languages import LANGUAGES

ROOT = Path(__file__).resolve().parents[1]


def verdict(text, path, is_dir=False):
    """Parse one ignore file and decide a single path against it.

    @param text (str): the ignore file content.
    @param path (str): the path relative to the root.
    @param is_dir (bool): whether the path is a directory.
    @return (bool): whether the path is ignored.
    """
    return ignored(parse_rules(text, ""), path, is_dir)


def test_patterns_that_never_compile_are_skipped():
    assert parse_rules("[[:nope:]]\n[[::]]x", "") == []
    assert parse_rules("[z-a]\n[a--b]\n/\n!\n", "") == []
    assert verdict("[z-a]\nx", "x") is True


def _check_grammars():
    """Load scripts/check_grammars.py as a module.

    @return (ModuleType): the script module.
    """
    spec = importlib.util.spec_from_file_location("check_grammars", ROOT / "scripts" / "check_grammars.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_grammar_versions_match_the_table_in_both_packages(tmp_path):
    check = _check_grammars()
    assert check.pin_problems(ROOT) == []
    for rel in ("src/selfgraph/code/languages.json", "pyproject.toml", "typescript/package.json"):
        (tmp_path / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / rel, tmp_path / rel)
    pyproject = tmp_path / "pyproject.toml"
    version = LANGUAGES["go"]["grammar"]["version"]
    pyproject.write_text(
        pyproject.read_text("utf-8").replace(f'"tree-sitter-go=={version}"', '"tree-sitter-go==0.0.1"')
    )
    package = json.loads((tmp_path / "typescript/package.json").read_text("utf-8"))
    del package["peerDependencies"]["tree-sitter-go"]
    (tmp_path / "typescript/package.json").write_text(json.dumps(package))
    assert check.pin_problems(tmp_path) == [
        f"go: pyproject.toml code extra pins tree-sitter-go at 0.0.1, the table says {version}",
        f"go: package.json peerDependencies does not pin tree-sitter-go, the table says {version}",
    ]


def test_grammar_check_needs_both_registries_and_the_npm_wasm_file(monkeypatch):
    check = _check_grammars()
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w:gz") as tar:
        tar.addfile(tarfile.TarInfo("package/package.json"), io.BytesIO())
    grammar = {**LANGUAGES["go"]["grammar"], "version": "1.0.0"}
    pages = {
        "https://pypi.org/pypi/tree-sitter-go/1.0.0/json": b"{}",
        "https://registry.npmjs.org/tree-sitter-go/1.0.0": b'{"dist": {"tarball": "https://t/go.tgz"}}',
        "https://t/go.tgz": archive.getvalue(),
    }
    monkeypatch.setattr(check, "_get", pages.get)
    assert check.registry_problems("go", grammar) == ["go: npm tree-sitter-go 1.0.0 has no tree-sitter-go.wasm"]
    assert check.registry_problems("go", {**grammar, "version": "9.9.9"}) == [
        "go: PyPI has no tree-sitter-go 9.9.9",
        "go: npm has no tree-sitter-go 9.9.9",
    ]


def test_grammar_check_reports_a_registry_it_cannot_read(monkeypatch, capsys):
    check = _check_grammars()

    def refused(url):
        raise urllib.error.URLError("connection refused")

    monkeypatch.setattr(check, "_get", refused)
    assert check.main(["go"]) == 1
    assert capsys.readouterr().out.splitlines() == [
        "go: could not read the registries: <urlopen error connection refused>",
        "1 problem(s) in pins and the registries for go",
    ]
