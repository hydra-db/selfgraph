import asyncio

from selfgraph import SelfGraph, SQLiteStore


async def main() -> None:
    async with SelfGraph(store=SQLiteStore(":memory:"), resolver="default") as graph:
        await graph.insert.facts({"entities": [{"type": "Person", "name": "Ann Lee", "aliases": ["Annie"]}]})
        result = await graph.insert.facts({"entities": [{"type": "Person", "name": "Annie"}]})

        for merge in result.merges:
            print(f"{merge.absorbed_id} merged into {merge.survivor_id} by {merge.reason}")


if __name__ == "__main__":
    asyncio.run(main())
