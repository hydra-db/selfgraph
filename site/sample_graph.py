import asyncio
import json
from pathlib import Path

from selfgraph import SelfGraph, SQLiteStore

HERE = Path(__file__).resolve().parent
DATA = HERE.parent / "benchmarks" / "agent" / "data"


async def main() -> None:
    """Write sample_graph.json, the graph on the home page, from the agent benchmark's facts."""
    schema = json.loads((DATA / "schema.json").read_text(encoding="utf-8"))
    facts = json.loads((DATA / "facts.json").read_text(encoding="utf-8"))
    async with SelfGraph(store=SQLiteStore(":memory:"), schema=schema, contradiction="supersede") as graph:
        await graph.insert.facts(facts)
        entities = [{"id": e.id, "name": e.name, "type": e.type} async for e in graph.entities.iterate()]
        page = await graph.relations.list(include_invalidated=True, limit=1000)
    day = "%Y-%m-%d"
    relations = [
        {
            "id": r.id,
            "from": r.from_entity,
            "type": r.type,
            "to": r.to_entity,
            "since": r.event_time.strftime(day),
            "until": r.invalidated_at and r.invalidated_at.strftime(day),
        }
        for r in page.items
    ]
    out = json.dumps({"entities": entities, "relations": relations}, indent=1, ensure_ascii=False)
    (HERE / "sample_graph.json").write_text(out + "\n", encoding="utf-8")


asyncio.run(main())
