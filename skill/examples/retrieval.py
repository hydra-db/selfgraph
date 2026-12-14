import asyncio
import sys

from selfgraph import SelfGraph, SQLiteStore


async def main():
    async with SelfGraph(SQLiteStore(sys.argv[1]), extraction="regex") as graph:
        await graph.insert.text("Ann works at Acme.", source_id="note")
        print((await graph.retrieve("Ann")).context)


asyncio.run(main())
