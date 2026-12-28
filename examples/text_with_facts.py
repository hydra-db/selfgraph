import asyncio

from selfgraph import SelfGraph, SQLiteStore

TEXT = "Ann joined Acme as CTO in 2024."


async def main() -> None:
    async with SelfGraph(store=SQLiteStore(":memory:")) as graph:
        facts = {
            "entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}],
            "relations": [
                {
                    "from_entity": "person:ann",
                    "type": "WORKS_AT",
                    "to_entity": "company:acme",
                    "properties": {"title": "CTO"},
                }
            ],
        }
        await graph.insert.text(TEXT, source_id="note", facts=facts)
        result = await graph.retrieve("where does Ann work")
        print(result.context)


if __name__ == "__main__":
    asyncio.run(main())
