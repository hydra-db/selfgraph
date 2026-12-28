import asyncio

from selfgraph import SelfGraph, SQLiteStore


async def main() -> None:
    async with SelfGraph(store=SQLiteStore(":memory:"), extraction="regex") as graph:
        notes = {"notes/acme.md": "Ann works at Acme.", "notes/globex.md": "Bob works at Globex."}
        for source in (await graph.insert.sync(notes)).sources:
            print(source.source_id, source.status)

        notes["notes/acme.md"] = "Ann works at Initech."
        del notes["notes/globex.md"]
        for source in (await graph.insert.sync(notes, remove_missing=True)).sources:
            print(source.source_id, source.status)


if __name__ == "__main__":
    asyncio.run(main())
