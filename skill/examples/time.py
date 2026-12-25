import asyncio
import sys

from selfgraph import SelfGraph, SQLiteStore


async def main():
    if len(sys.argv) < 3:
        sys.exit(
            f"usage: python {sys.argv[0]} GRAPH.sqlite RELATION_ID"
            "\nrelation ids: selfgraph --store sqlite --uri GRAPH.sqlite relation list"
        )
    async with SelfGraph(SQLiteStore(sys.argv[1]), extraction="regex") as graph:
        print(await graph.relations.versions(sys.argv[2]))


asyncio.run(main())
