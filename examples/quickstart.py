import asyncio

from selfgraph import SelfGraph, SQLiteStore


async def main() -> None:
    async with SelfGraph(store=SQLiteStore("quickstart.sqlite")) as graph:
        await graph.insert.facts(
            {
                "entities": [
                    {"id": "person:jane", "type": "Person", "name": "Jane Doe"},
                    {"id": "company:acme", "type": "Company", "name": "Acme"},
                    {"id": "company:beta", "type": "Company", "name": "Beta Corp"},
                ],
                "relations": [
                    {
                        "from_entity": "person:jane",
                        "type": "WORKS_AT",
                        "to_entity": "company:acme",
                        "properties": {"title": "CEO"},
                    },
                    {"from_entity": "company:acme", "type": "ACQUIRED", "to_entity": "company:beta"},
                ],
            }
        )

        jane = await graph.entities.get("person:jane")
        if jane is not None:
            print("entity:", jane.name, jane.type)

        print("companies:")
        async for company in graph.entities.iterate(type="Company"):
            print(" -", company.name)

        result = await graph.retrieve("who runs Acme and what did they acquire")
        print("\ncontext:")
        print(result.context)


asyncio.run(main())
