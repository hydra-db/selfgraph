import asyncio
import sys

from selfgraph import SelfGraph, SQLiteStore


async def main():
    async with SelfGraph(SQLiteStore(sys.argv[1]), extraction="regex") as graph:
        print(await graph.relations.versions(sys.argv[2]))


asyncio.run(main())
