import asyncio
import sys

from selfgraph import KuzuStore, SelfGraph


async def main():
    async with SelfGraph(KuzuStore(sys.argv[1], buffer_pool_size=128 << 20), extraction="regex") as graph:
        await graph.insert.text("Ann works at Acme.", source_id="note")
        print((await graph.retrieve("Ann")).context)


asyncio.run(main())
