import asyncio

from selfgraph import SelfGraph, SQLiteStore


async def main() -> None:
    async with SelfGraph(store=SQLiteStore(":memory:")) as graph:
        await graph.entities.create("Ann", "Person", id="person:ann")
        await graph.entities.create("Acme", "Company", id="company:acme")

        original = await graph.relations.create(
            "person:ann",
            "WORKS_AT",
            "company:acme",
            properties={"role": "Developer"},
            event_time="2025-01-01",
        )
        await graph.relations.update(original.id, set_properties={"role": "Engineer"})

        now = await graph.retrieve("Ann", as_of="2025-06-01")
        then = await graph.retrieve("Ann", as_of="2025-06-01", known_at=original.created_at)
        print("Corrected role:", now.subgraph.relations[0].properties["role"])
        print("Role as first recorded:", then.subgraph.relations[0].properties["role"])


if __name__ == "__main__":
    asyncio.run(main())
