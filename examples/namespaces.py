import asyncio

from selfgraph import SelfGraph, SQLiteStore


async def main() -> None:
    store = SQLiteStore(":memory:")
    team_a = SelfGraph(store=store, namespace="team-a")
    team_b = SelfGraph(store=store, namespace="team-b")
    async with team_a, team_b:
        await team_a.entities.create("Acme", "Company")
        await team_b.entities.create("Globex", "Company")
        print("team-a:", [e.name async for e in team_a.entities.iterate()])
        print("team-b:", [e.name async for e in team_b.entities.iterate()])
        print("namespaces:", [(n.namespace, n.entities) for n in await team_a.namespaces()])


if __name__ == "__main__":
    asyncio.run(main())
