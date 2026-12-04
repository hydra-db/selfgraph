import asyncio
from pathlib import Path
from tempfile import TemporaryDirectory

from selfgraph import KuzuStore, SelfGraph


async def main() -> None:
    with TemporaryDirectory() as directory:
        store = KuzuStore(str(Path(directory) / "graph.kuzu"))
        async with SelfGraph(store, resolver="default") as graph:
            await graph.insert.facts(
                {
                    "entities": [
                        {
                            "type": "Company",
                            "name": "International Business Machines",
                            "external_ids": {"ticker": "IBM"},
                        }
                    ]
                }
            )
            result = await graph.insert.facts(
                {"entities": [{"type": "Company", "name": "Big Blue", "external_ids": {"ticker": "IBM"}}]}
            )
            companies = [company async for company in graph.entities.iterate(type="Company")]
            assert len(companies) == 1
            assert len(result.merges) == 1
            assert "Big Blue" in companies[0].aliases
            print(f"Big Blue resolves to {companies[0].name}.")


if __name__ == "__main__":
    asyncio.run(main())
