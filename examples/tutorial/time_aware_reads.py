import asyncio
from pathlib import Path
from tempfile import TemporaryDirectory

from selfgraph import KuzuStore, SelfGraph


async def main() -> None:
    with TemporaryDirectory() as directory:
        async with SelfGraph(KuzuStore(str(Path(directory) / "graph.kuzu"))) as graph:
            await graph.insert.facts(
                {
                    "entities": [
                        {"id": "person:jane", "type": "Person", "name": "Jane"},
                        {"id": "company:acme", "type": "Company", "name": "Acme"},
                    ],
                    "relations": [{"from_entity": "person:jane", "type": "WORKS_AT", "to_entity": "company:acme"}],
                },
                event_time="2025-01-01",
            )

            before = await graph.retrieve("Jane", as_of="2024-12-31")
            after = await graph.retrieve("Jane", as_of="2025-01-02")
            assert before.subgraph.relations == []
            assert [relation.to_entity for relation in after.subgraph.relations] == ["company:acme"]
            print("Before January 2025: no employer. From January 2025: Acme.")


if __name__ == "__main__":
    asyncio.run(main())
