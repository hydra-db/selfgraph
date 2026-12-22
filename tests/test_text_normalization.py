import asyncio

from helpers import extracting_llm, make_store

from selfgraph import SelfGraph


def test_promoted_preference_key_uses_canonical_type():
    async def check():
        llm = extracting_llm([("Person", "Ann"), ("DB", "HydraDB")], [("Ann", "PREFERS", "HydraDB")])
        async with SelfGraph(
            make_store(),
            llm=llm,
            resolver="exact",
            schema={"entities": [{"name": "Person"}, {"name": "Database", "aliases": ["DB"]}]},
        ) as graph:
            first = await graph.insert.text("Ann likes HydraDB.")
            llm.responses.update(
                extracting_llm([("Person", "Ann"), ("Database", "HydraDB")], [("Ann", "PREFERS", "HydraDB")]).responses
            )
            second = await graph.insert.text("Ann likes HydraDB.", force=True)
            assert first.preferences[0].key == second.preferences[0].key == "database"
            assert first.preferences[0].id == second.preferences[0].id
            assert len((await graph.preferences.list()).items) == 1

    asyncio.run(check())
