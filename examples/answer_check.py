import asyncio

from selfgraph import SelfGraph, SQLiteStore


async def main() -> None:
    async with SelfGraph(store=SQLiteStore(":memory:")) as graph:
        await graph.insert.facts(
            {
                "entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}],
                "relations": [{"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}],
            }
        )
        report = await graph.check_answerable("What is the salary of Ann at Acme?")
        print("verdict:", report.verdict, "missing:", report.missing)

        result = await graph.retrieve("where does Ann work", numbered=True)
        print(result.context)
        citations = await graph.check_citations("Ann works at Acme [1]. She earns a lot [7].", result)
        print("ok:", citations.ok, "unknown:", citations.unknown)


if __name__ == "__main__":
    asyncio.run(main())
