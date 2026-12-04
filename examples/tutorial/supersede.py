import asyncio
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory

from selfgraph import KuzuStore, SelfGraph

SCHEMA = {
    "entities": [{"name": "Person"}, {"name": "Company"}],
    "relations": [{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}, "to": {"types": ["Company"]}}],
}


async def main() -> None:
    with TemporaryDirectory() as directory:
        store = KuzuStore(str(Path(directory) / "graph.kuzu"))
        async with SelfGraph(store, schema=SCHEMA, contradiction="supersede") as graph:
            await graph.insert.facts(
                {
                    "entities": [
                        {"id": "person:jane", "type": "Person", "name": "Jane"},
                        {"id": "company:acme", "type": "Company", "name": "Acme"},
                        {"id": "company:globex", "type": "Company", "name": "Globex"},
                    ],
                    "relations": [{"from_entity": "person:jane", "type": "WORKS_AT", "to_entity": "company:acme"}],
                },
                event_time="2024-01-01",
            )
            known_before_change = datetime.now(timezone.utc)
            await graph.relations.create("person:jane", "WORKS_AT", "company:globex", event_time="2025-01-01")

            old = await graph.retrieve("Jane", as_of="2024-06-01")
            corrected = await graph.retrieve("Jane", as_of="2025-06-01")
            before_change = await graph.retrieve("Jane", as_of="2025-06-01", known_at=known_before_change)
            assert [relation.to_entity for relation in old.subgraph.relations] == ["company:acme"]
            assert [relation.to_entity for relation in corrected.subgraph.relations] == ["company:globex"]
            assert [relation.to_entity for relation in before_change.subgraph.relations] == ["company:acme"]
            print("June 2024: Acme. June 2025: Globex. Before the correction was known: Acme.")


if __name__ == "__main__":
    asyncio.run(main())
