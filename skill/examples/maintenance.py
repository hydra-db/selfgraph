import asyncio
import sys

from selfgraph import KuzuStore, SelfGraph


async def main():
    async with SelfGraph(KuzuStore(sys.argv[1], buffer_pool_size=128 << 20), extraction="regex") as graph:
        print(await graph.maintenance.decay(half_life_days=30))
        print(await graph.maintenance.prune(min_relevance=0.05))


asyncio.run(main())
