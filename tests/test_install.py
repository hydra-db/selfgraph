import json
import os
import sys
from pathlib import Path

import pytest

from selfgraph import _install
from selfgraph.cli import main
from selfgraph.errors import ValidationError
from selfgraph.runtime import SETTING_KEYS

ROOT = Path(__file__).resolve().parents[1]
SKILL = (ROOT / ("skill/SKILL.md" if (ROOT / "skill/SKILL.md").is_file() else "SKILL.md")).read_text(encoding="utf-8")
CODEX = 'model = "o3"\n\n[mcp_servers.other]\ncommand = "other"\nargs = []\n'


@pytest.mark.parametrize("agent,rel", [("cursor", ".cursor/mcp.json"), ("codex", ".codex/config.toml")])
def test_install_merges_settings_and_shows_a_real_diff(capsys, dirs, agent, rel):
    project, _ = dirs
    assert install(capsys, agent, "--store", "kuzu", "--uri", "graph.kuzu", "--namespace", "first")[0] == 0
    path = project / rel
    before = path.read_text()
    code, out, _ = install(capsys, agent, "--namespace", "second", "--dry-run")
    assert code == 0 and path.read_text() == before
    assert f"--- a/{rel}" in out and f"+++ b/{rel}" in out
    assert any(line.startswith("+") and "second" in line for line in out)
    assert install(capsys, agent, "--namespace", "second")[0] == 0
    text = path.read_text()
    assert "SELFGRAPH_STORE" in text and "graph.kuzu" in text and "second" in text
    assert install(capsys, agent, "--namespace", "second")[1][0].startswith(f"{agent}: unchanged")


def test_llm_enable_installs_merges_and_references_the_key(capsys, dirs, monkeypatch):
    project, _ = dirs
    assert install(capsys, "cursor", "--store", "kuzu", "--uri", "graph.kuzu")[0] == 0
    calls = []
    monkeypatch.setattr("selfgraph.cli.install_llm", lambda: calls.append(True))
    monkeypatch.setenv("MY_KEY", "private-key")
    argv = [
        "llm",
        "enable",
        "local/model",
        "cursor",
        "--api-key-env",
        "MY_KEY",
        "--llm-base-url",
        "http://127.0.0.1:8000",
    ]
    before = snapshot(project)
    assert main([*argv, "--dry-run"]) == 0
    assert "+" in capsys.readouterr().out and calls == [] and snapshot(project) == before
    assert main(argv) == 0
    out = capsys.readouterr().out
    assert "+++ b/.cursor/mcp.json" in out and "private-key" not in out and calls == [True]
    env = json.loads((project / ".cursor/mcp.json").read_text())["mcpServers"]["selfgraph"]["env"]
    assert env == {
        "SELFGRAPH_STORE": "kuzu",
        "SELFGRAPH_URI": "graph.kuzu",
        "SELFGRAPH_LLM_PROVIDER": "local",
        "SELFGRAPH_LLM_MODEL": "model",
        "SELFGRAPH_LLM_API_KEY_ENV": "MY_KEY",
        "SELFGRAPH_LLM_BASE_URL": "http://127.0.0.1:8000",
    }
    assert install(capsys, "cursor")[0] == 0
    assert json.loads((project / ".cursor/mcp.json").read_text())["mcpServers"]["selfgraph"]["env"] == env


def test_dry_run_masks_existing_credentials(capsys, dirs):
    project, _ = dirs
    folder = project / ".cursor"
    folder.mkdir()
    path = folder / "mcp.json"
    path.write_text(
        json.dumps(
            {
                "mcpServers": {
                    "selfgraph": {
                        "env": {
                            "SELFGRAPH_LLM_API_KEY": "private-key",
                            "SELFGRAPH_URI": 'bolt://user:private-"password@host:7687',
                        }
                    }
                }
            }
        )
    )
    path.write_text(path.read_text().replace("@", r"\u0040").replace("API_KEY", r"\u0041PI_KEY"))
    code, out, _ = install(capsys, "cursor", "--namespace", "second", "--dry-run")
    assert code == 0
    assert "+++ b/.cursor/mcp.json" in out
    assert "private-" not in "\n".join(out)
    assert any(line.startswith("-") and "host:7687" in line for line in out)


def test_llm_key_reference_resolves_at_runtime(monkeypatch):
    from selfgraph.runtime import GraphSettings, _build_llm

    monkeypatch.setenv("MY_KEY", "private-key")
    config = _build_llm(
        GraphSettings(
            llm_provider="local",
            llm_model="model",
            llm_api_key_env="MY_KEY",
            llm_base_url="http://127.0.0.1:8000",
        )
    )
    assert config.api_key == "private-key"
    with pytest.raises(ValidationError, match="environment variable name"):
        _build_llm(GraphSettings(llm_api_key_env="bad name"))


def test_llm_extra_targets_the_running_interpreter(monkeypatch):
    calls = []
    monkeypatch.setattr(_install.shutil, "which", lambda _: "uv")
    monkeypatch.setattr(_install.subprocess, "run", lambda args, **kwargs: calls.append(args))
    _install.install_llm()
    assert calls == [["uv", "pip", "install", "--python", sys.executable, "selfgraph[llm]"]]


def test_dry_run_reports_a_missing_final_newline(capsys, dirs):
    project, _ = dirs
    install(capsys, "cursor")
    path = project / ".cursor/mcp.json"
    path.write_text(path.read_text().rstrip("\n"))
    assert "\\ No newline at end of file" in install(capsys, "cursor", "--dry-run")[1]


def test_skill_directory_is_installed_repaired_and_removed(capsys, dirs):
    project, _ = dirs
    target = project / ".claude/skills/selfgraph"
    assert install(capsys, "claude", "--dry-run")[0] == 0
    assert not target.exists()
    assert install(capsys, "claude")[0] == 0
    for rel in ("references/retrieval.md", "examples/retrieval.py", "scripts/readiness.sh"):
        assert (target / rel).is_file()
    assert os.name == "nt" or os.access(target / "scripts/readiness.sh", os.X_OK)
    reference = target / "references/retrieval.md"
    text = reference.read_text()
    reference.unlink()
    assert install(capsys, "claude")[0] == 0
    assert reference.read_text() == text
    assert install(capsys, "claude", "--remove")[0] == 0
    assert not target.exists()


@pytest.fixture
def dirs(tmp_path, monkeypatch):
    """Run in an empty project folder with an empty home folder and no SELFGRAPH_* variables.

    @param tmp_path (Path): the test's temporary folder.
    @param monkeypatch (pytest.MonkeyPatch): restores the environment afterwards.
    @return (tuple[Path, Path]): the project and home folders.
    """
    project, home = tmp_path / "project", tmp_path / "home"
    project.mkdir()
    home.mkdir()
    monkeypatch.chdir(project)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    for key in SETTING_KEYS:
        monkeypatch.delenv(f"SELFGRAPH_{key.upper()}", raising=False)
    monkeypatch.setattr("selfgraph.cli.server_command", lambda: ("selfgraph", ["mcp"]))
    return project, home


def install(capsys, *argv):
    code = main(["install", *argv])
    out, err = capsys.readouterr()
    return code, out.splitlines(), err.splitlines()


def snapshot(*roots):
    return {str(p): p.read_bytes() for root in roots for p in sorted(root.rglob("*")) if p.is_file()}


def test_warns_for_hydradb_without_a_token(capsys, dirs, monkeypatch):
    project, _ = dirs
    args = (_install.AGENTS[0], "--uri", "bolt://127.0.0.1:7687")
    code, _, err = install(capsys, *args)
    assert code == 0
    assert err == ["warning: HydraDB needs a token. Set SELFGRAPH_AUTH in the environment that starts the MCP server."]
    monkeypatch.setenv("SELFGRAPH_AUTH", "local-test-token")
    assert install(capsys, *args)[2] == []
    assert "local-test-token" not in (project / ".mcp.json").read_text()
    monkeypatch.delenv("SELFGRAPH_AUTH")
    assert install(capsys, *args, "--remove")[2] == []


def test_writes_each_agents_file_shape(capsys, dirs):
    project, home = dirs
    code, out, _ = install(capsys, "claude", "cursor", "vscode", "gemini", "windsurf", "codex")
    assert code == 0
    assert out == [
        "claude: wrote .mcp.json",
        "claude: wrote .claude/skills/selfgraph/SKILL.md",
        "cursor: wrote .cursor/mcp.json",
        "vscode: wrote .vscode/mcp.json",
        "gemini: wrote .gemini/settings.json",
        "windsurf: wrote ~/.codeium/windsurf/mcp_config.json",
        "codex: wrote .codex/config.toml",
        "Restart or reload the agent to pick up the change.",
    ]
    stdio = {"type": "stdio", "command": "selfgraph", "args": ["mcp"]}
    plain = {"command": "selfgraph", "args": ["mcp"]}
    for path, key, entry in [
        (project / ".mcp.json", "mcpServers", stdio),
        (project / ".cursor/mcp.json", "mcpServers", stdio),
        (project / ".vscode/mcp.json", "servers", stdio),
        (project / ".gemini/settings.json", "mcpServers", plain),
        (home / ".codeium/windsurf/mcp_config.json", "mcpServers", plain),
    ]:
        assert path.read_text(encoding="utf-8") == json.dumps({key: {"selfgraph": entry}}, indent=2) + "\n"
    assert (project / ".claude/skills/selfgraph/SKILL.md").read_text(encoding="utf-8") == SKILL
    toml = '[mcp_servers.selfgraph]\ncommand = "selfgraph"\nargs = ["mcp"]\n'
    assert (project / ".codex/config.toml").read_text(encoding="utf-8") == toml


def test_global_writes_user_files(capsys, dirs):
    project, home = dirs
    code, out, _ = install(capsys, "claude", "--global")
    assert code == 0
    assert out[:2] == ["claude: wrote ~/.claude.json", "claude: wrote ~/.claude/skills/selfgraph/SKILL.md"]
    assert json.loads((home / ".claude.json").read_text())["mcpServers"]["selfgraph"]["command"] == "selfgraph"
    assert not list(project.iterdir())


def test_merges_with_other_servers_idempotently_and_removes(capsys, dirs):
    project, _ = dirs
    (project / ".cursor").mkdir()
    cursor = {"theme": "dark", "mcpServers": {"other": {"command": "other", "args": ["x"]}}}
    (project / ".cursor/mcp.json").write_text(json.dumps(cursor), encoding="utf-8")
    (project / ".codex").mkdir()
    (project / ".codex/config.toml").write_bytes(CODEX.encode())

    assert install(capsys, "--store", "kuzu")[0] == 0
    first = snapshot(project)
    merged = json.loads((project / ".cursor/mcp.json").read_text())
    assert merged == {
        "theme": "dark",
        "mcpServers": {
            "other": {"command": "other", "args": ["x"]},
            "selfgraph": {
                "type": "stdio",
                "command": "selfgraph",
                "args": ["mcp"],
                "env": {"SELFGRAPH_STORE": "kuzu"},
            },
        },
    }
    assert (project / ".codex/config.toml").read_text() == CODEX + (
        '\n[mcp_servers.selfgraph]\ncommand = "selfgraph"\nargs = ["mcp"]\n\n'
        '[mcp_servers.selfgraph.env]\nSELFGRAPH_STORE = "kuzu"\n'
    )
    unchanged = ["cursor: unchanged .cursor/mcp.json", "codex: unchanged .codex/config.toml"]
    assert install(capsys, "--store", "kuzu")[1] == unchanged
    assert snapshot(project) == first

    assert install(capsys, "--remove")[1] == [
        "cursor: wrote .cursor/mcp.json",
        "codex: wrote .codex/config.toml",
        "Restart or reload the agent to pick up the change.",
    ]
    assert json.loads((project / ".cursor/mcp.json").read_text()) == cursor
    assert (project / ".codex/config.toml").read_bytes() == CODEX.encode()
    assert install(capsys, "--remove")[1] == unchanged


def test_remove_drops_the_skill(capsys, dirs):
    project, _ = dirs
    install(capsys, "claude")
    code, out, _ = install(capsys, "claude", "--remove")
    assert code == 0
    assert out[:2] == ["claude: wrote .mcp.json", "claude: removed .claude/skills/selfgraph/SKILL.md"]
    assert json.loads((project / ".mcp.json").read_text()) == {"mcpServers": {}}
    assert not (project / ".claude/skills/selfgraph").exists()


def test_dry_run_writes_nothing(capsys, dirs):
    project, home = dirs
    (project / ".gemini").mkdir()
    code, out, _ = install(capsys, "--dry-run", "claude", "gemini")
    assert code == 0
    assert "+++ b/.mcp.json" in out
    assert [line for line in out if ": would " in line or line.startswith("Dry run:")] == [
        "claude: would write .mcp.json",
        "claude: would write .claude/skills/selfgraph/SKILL.md",
        "gemini: would write .gemini/settings.json",
        "Dry run: nothing was written.",
    ]
    assert snapshot(project, home) == {}


def test_detects_agents_by_config_folder(capsys, dirs):
    project, home = dirs
    code, _, err = install(capsys)
    assert (code, err[0]) == (
        2,
        "error[invalid_argument]: found no agent config folder in this folder; "
        "name one or more of: claude, cursor, vscode, gemini, windsurf, codex",
    )
    for folder in (project / ".vscode", project / ".claude", home / ".codeium/windsurf", home / ".gemini"):
        folder.mkdir(parents=True)
    out = install(capsys, "--dry-run")[1]
    assert "+++ b/.vscode/mcp.json" in out
    assert [line.split(":")[0] for line in out if ": would " in line] == ["claude", "claude", "vscode"]
    assert [line for line in install(capsys, "--dry-run", "--global")[1] if ": would " in line] == [
        "gemini: would write ~/.gemini/settings.json",
        "windsurf: would write ~/.codeium/windsurf/mcp_config.json",
    ]


def test_unsupported_scope_and_unknown_agent_fail(capsys, dirs):
    assert install(capsys, "vscode", "--global")[2][0] == (
        "error[invalid_argument]: vscode has no user-level config; run install vscode without --global"
    )
    code, _, err = install(capsys, "cursor", "nope")
    assert (code, err[0]) == (
        2,
        "error[invalid_argument]: unknown agent 'nope'; choose from claude, cursor, vscode, gemini, windsurf, codex",
    )
    assert "field: agents" in err
    assert snapshot(*dirs) == {}


@pytest.mark.parametrize(
    "argv",
    [
        ["--store", "neo4j", "--uri", "bolt://db:7687", "--auth", "neo4j:secret"],
        ["--store", "neo4j", "--uri", "bolt://neo4j:secret@db:7687"],
        ["--llm-api-key", "sk-secret"],
        ["--llm-base-url", "https://u:secret@llm.example"],
    ],
)
def test_credentials_stay_out_of_project_files(capsys, dirs, argv):
    code, _, err = install(capsys, "claude", *argv)
    flag = argv[-2]
    key = flag[2:].replace("-", "_")
    assert code == 2
    assert err[0] == (
        f"error[credential_in_project]: {flag} holds a credential and .mcp.json may be committed; pass --global to write "
        "the user config, or keep the credential in the agent's environment"
    )
    assert f"field: {key}" in err
    assert "secret" not in "\n".join(err)
    assert snapshot(*dirs) == {}
    assert install(capsys, "claude", "--global", *argv)[0] == 0
    entry = json.loads((dirs[1] / ".claude.json").read_text())["mcpServers"]["selfgraph"]
    assert entry["env"][f"SELFGRAPH_{key.upper()}"] == argv[-1]


@pytest.mark.parametrize(
    ("rel", "text", "message"),
    [
        (".cursor/mcp.json", "{nope", "cannot update '.cursor/mcp.json': not valid JSON"),
        (".cursor/mcp.json", "[]", "cannot update '.cursor/mcp.json': not a JSON object"),
        (".cursor/mcp.json", '{"mcpServers": []}', "cannot update '.cursor/mcp.json': mcpServers is not an object"),
        (".codex/config.toml", 'a = "x\n', "cannot update '.codex/config.toml': not valid TOML at line 1"),
        (".codex/config.toml", "a = 1\nb = [\n  1,\n", "cannot update '.codex/config.toml': not valid TOML at line 2"),
        (
            ".codex/config.toml",
            "[mcp_servers]\nselfgraph = { command = 'x' }\n",
            "cannot update '.codex/config.toml': it sets mcp_servers.selfgraph outside a [mcp_servers.selfgraph] "
            "table; move it into one or remove it",
        ),
    ],
)
def test_bad_file_fails_without_writing_anything(capsys, dirs, rel, text, message):
    project, _ = dirs
    (project / rel).parent.mkdir()
    (project / rel).write_text(text, encoding="utf-8")
    before = snapshot(project)
    code, out, err = install(capsys, "claude", "cursor", "codex")
    assert (code, out, err[0]) == (2, [], f"error[invalid_argument]: {message}")
    assert snapshot(project) == before


@pytest.mark.skipif(sys.platform == "win32" or os.geteuid() == 0, reason="needs POSIX permissions")
def test_unreadable_file_fails(capsys, dirs):
    project, _ = dirs
    (project / ".gemini").mkdir()
    (project / ".gemini/settings.json").write_text("{}", encoding="utf-8")
    (project / ".gemini/settings.json").chmod(0)
    try:
        assert install(capsys, "gemini")[2][0] == "error[invalid_argument]: cannot read '.gemini/settings.json'"
    finally:
        (project / ".gemini/settings.json").chmod(0o600)


def test_settings_given_as_flags_go_to_env(capsys, dirs, monkeypatch):
    project, _ = dirs
    monkeypatch.setenv("SELFGRAPH_LEVEL", "light")
    argv = ["--store", "kuzu", "--auth", "u:p", "install", "gemini", "--uri", "graph.kuzu", "--namespace", "team"]
    assert main(argv) == 0
    assert capsys.readouterr().err == "warning: --auth is ignored by store kuzu\n"
    entry = json.loads((project / ".gemini/settings.json").read_text())["mcpServers"]["selfgraph"]
    assert entry["env"] == {"SELFGRAPH_STORE": "kuzu", "SELFGRAPH_URI": "graph.kuzu", "SELFGRAPH_NAMESPACE": "team"}


def test_server_command_falls_back_to_this_interpreter(monkeypatch):
    monkeypatch.setattr(_install.shutil, "which", lambda name: None)
    assert _install.server_command() == (sys.executable, ["-m", "selfgraph", "mcp"])
    monkeypatch.setattr(_install.shutil, "which", lambda name: "/elsewhere/bin/selfgraph")
    assert _install.server_command() == (sys.executable, ["-m", "selfgraph", "mcp"])


def test_toml_merge_keeps_the_rest_of_the_file():
    entry = {"command": "selfgraph", "args": ["mcp"], "env": {"SELFGRAPH_URI": 'a "b"\\c'}}
    text = (
        '# top\r\nnote = """\n[mcp_servers.selfgraph]\n"""\n\n[mcp_servers.selfgraph]\ncommand = "old"\n'
        '\n[mcp_servers.selfgraph.env]\nX = "1"\n\n# next\n[profiles.fast]\nmodel = "o4"\n'
    )
    merged = _install._merge_toml(text, entry, "c.toml")
    assert merged == (
        '# top\r\nnote = """\n[mcp_servers.selfgraph]\n"""\n\n[mcp_servers.selfgraph]\ncommand = "selfgraph"\n'
        'args = ["mcp"]\n\n[mcp_servers.selfgraph.env]\nX = "1"\nSELFGRAPH_URI = "a \\"b\\"\\\\c"\n\n# next\n'
        '[profiles.fast]\nmodel = "o4"\n'
    )
    assert _install._merge_toml(merged, entry, "c.toml") == merged
    assert _install._merge_toml(merged, None, "c.toml") == (
        '# top\r\nnote = """\n[mcp_servers.selfgraph]\n"""\n\n\n# next\n[profiles.fast]\nmodel = "o4"\n'
    )
    assert _install._merge_toml("a = 1", entry, "c.toml").startswith("a = 1\n\n[mcp_servers.selfgraph]\n")
    assert _install._merge_toml(None, None, "c.toml") is None
