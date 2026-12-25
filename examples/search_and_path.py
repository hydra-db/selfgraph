import asyncio

from selfgraph import SelfGraph, SQLiteStore


async def main() -> None:
    async with SelfGraph(store=SQLiteStore(":memory:")) as graph:
        await graph.insert.facts(
            {
                "entities": [
                    {"type": "Person", "name": "Ann"},
                    {"type": "Company", "name": "Acme"},
                    {"type": "Company", "name": "Globex"},
                ],
                "relations": [
                    {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"},
                    {"from_entity": "company:acme", "type": "ACQUIRED", "to_entity": "company:globex"},
                ],
            }
        )
        found = await graph.search("globex", kinds=["entity"], k=3)
        print("search:", [hit.id for hit in found.hits])
        path = await graph.find_path("person:ann", "company:globex")
        print("path:", [(step.relation.type, step.entity.id) for step in path.steps])


if __name__ == "__main__":
    asyncio.run(main())
