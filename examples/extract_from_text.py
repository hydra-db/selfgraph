import asyncio

from selfgraph import SelfGraph, SQLiteStore


async def main() -> None:
    async with SelfGraph(store=SQLiteStore("extract.sqlite")) as graph:
        res = await graph.insert.text("Jane Doe founded Acme in London. Acme later acquired Beta Corp.")
        for warning in res.warnings:
            print("warning:", warning.message)
        print("entities:", [(e.type, e.name) for e in res.entities])
        print("relations:", [(r.from_entity, r.type, r.to_entity) for r in res.relations])


asyncio.run(main())
