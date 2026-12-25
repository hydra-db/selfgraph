import asyncio

from selfgraph import Definition, EntityType, Schema, SelfGraph, SQLiteStore

schema = Schema(
    entities=[
        EntityType(
            name="Company",
            synonyms=["employer", "firm"],
            certified=True,
            definitions=[Definition(name="headcount", expression="count(Person)", synonyms=["staff size"])],
        ),
    ],
)


async def main() -> None:
    async with SelfGraph(store=SQLiteStore(":memory:"), schema=schema) as graph:
        await graph.insert.facts({"entities": [{"name": "Acme", "type": "Company"}]})
        report = await graph.check_answerable("What is the staff size of the firm Acme by ad spend?")
        for term in report.terms:
            print(term.term, "->", term.status, term.matches)
        print("verdict:", report.verdict)


if __name__ == "__main__":
    asyncio.run(main())
