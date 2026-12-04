from helpers import fresh_graph, run

from selfgraph.mcp import server


def test_content_upsert_aliases_preserve_records():
    g = fresh_graph("content-verbs", extraction="regex")

    async def check():
        try:
            assert g.content is g.insert
            first = await g.content.upsert_text("Ann works at Acme.", source_id="note")
            second = await g.insert.text("Ann works at Acme.", source_id="note")
            assert first.source_version == second.source_version
            facts = {"entities": [{"name": "Ann", "type": "Person"}]}
            one = await g.content.upsert_facts(facts)
            two = await g.insert.facts(facts)
            assert [e.id for e in one.entities] == [e.id for e in two.entities]
        finally:
            await g.close()

    run(check())


def test_write_tool_descriptions_name_semantics():
    tools = {tool.__name__: tool for tool in server.TOOLS}
    for name in ("upsert_text", "upsert_facts"):
        assert "upsert" in tools[name].__doc__
    for name in ("create_relation", "create_preference", "create_decision"):
        assert "fail if" in tools[name].__doc__
        assert "upsert_facts" in tools[name].__doc__
