import asyncio
import sys

from selfgraph import SelfGraph, SQLiteStore


async def main():
    if len(sys.argv) < 2:
        sys.exit(f"usage: python {sys.argv[0]} GRAPH.sqlite")
    async with SelfGraph(SQLiteStore(sys.argv[1]), extraction="regex") as graph:
        await graph.insert.text("Ann works at Acme.", source_id="note")
        print((await graph.retrieve("Ann")).context)


asyncio.run(main())
