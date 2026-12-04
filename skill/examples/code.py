import asyncio
import sys

from selfgraph import KuzuStore, SelfGraph


async def main():
    async with SelfGraph(KuzuStore(sys.argv[1], buffer_pool_size=128 << 20), extraction="regex") as graph:
        print(await graph.code.index(sys.argv[2], languages=["python"]))


asyncio.run(main())
