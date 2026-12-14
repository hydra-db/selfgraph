import asyncio

from selfgraph import SelfGraph, SQLiteStore


async def main() -> None:
    schema = {
        "entities": [{"name": "Person"}, {"name": "Company"}],
        "relations": [
            {"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}, "to": {"types": ["Company"]}}
        ],
    }
    async with SelfGraph(store=SQLiteStore(":memory:"), schema=schema, contradiction="supersede") as graph:
        await graph.entities.create("Ann", "Person", id="person:ann")
        await graph.entities.create("Acme", "Company", id="company:acme")
        await graph.entities.create("Globex", "Company", id="company:globex")

        await graph.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2024-01-01")
        await graph.relations.create("person:ann", "WORKS_AT", "company:globex", event_time="2025-01-01")

        current = await graph.retrieve("Ann")
        past = await graph.retrieve("Ann", as_of="2024-06-01")
        print("Current employer:", current.subgraph.relations[0].to_entity)
        print("Employer in June 2024:", past.subgraph.relations[0].to_entity)


if __name__ == "__main__":
    asyncio.run(main())
