import asyncio
import sys

from selfgraph import SelfGraph, SQLiteStore


async def main():
    if len(sys.argv) < 2:
        sys.exit(f"usage: python {sys.argv[0]} GRAPH.sqlite")
    async with SelfGraph(SQLiteStore(sys.argv[1]), extraction="regex") as graph:
        print(await graph.maintenance.decay(half_life_days=30))
        print(await graph.maintenance.prune(min_relevance=0.05))


asyncio.run(main())
