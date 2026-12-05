import json
import subprocess
import sys
from pathlib import Path

from typing_extensions import assert_type

from selfgraph import Entity, EntityMatch, InsertResult, KuzuStore, RetrievalResult, SelfGraph


async def typed_calls(graph: SelfGraph) -> None:
    assert_type(await graph.entities.get("person:jane"), Entity | None)
    assert_type(await graph.entities.find("Jane"), list[EntityMatch])
    assert_type(await graph.insert.text("Jane founded Acme."), InsertResult)
    assert_type(await graph.retrieve(entity_ids=["person:jane"], strategy="bfs"), RetrievalResult)
    SelfGraph(KuzuStore("graph.kuzu"), namesapce="docs")  # type: ignore
    await graph.retrieve("Jane", entity_ids=["person:jane"])  # type: ignore
    await graph.retrieve("Jane", strategy="random")  # type: ignore
    await graph.insert.text("Jane founded Acme.", souce_id="article")  # type: ignore
    await graph.entities.find("Jane", fuzzie=True)  # type: ignore
    await graph.check_answerable("Jane founded Acme?", depht=2)  # type: ignore


def test_public_examples_typecheck(tmp_path: Path) -> None:
    root = Path(__file__).resolve().parents[1]
    config = tmp_path / "pyrightconfig.json"
    config.write_text(
        json.dumps(
            {
                "typeCheckingMode": "strict",
                "reportUnnecessaryTypeIgnoreComment": True,
                "pythonVersion": "3.10",
                "extraPaths": [str(root / "src")],
            }
        ),
        encoding="utf-8",
    )
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "pyright",
            "--project",
            str(config),
            "--pythonpath",
            sys.executable,
            str(root / "examples"),
            __file__,
        ],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
