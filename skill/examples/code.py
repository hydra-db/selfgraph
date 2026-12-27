import asyncio
import sys

from selfgraph import SelfGraph, SQLiteStore


async def main():
    if len(sys.argv) < 3:
        sys.exit(f"usage: python {sys.argv[0]} GRAPH.sqlite DIR")
    async with SelfGraph(SQLiteStore(sys.argv[1]), extraction="regex") as graph:
        print(await graph.code.index(sys.argv[2], languages=["python"]))


asyncio.run(main())
