from helpers import fresh_graph, run


def test_shared_update_and_clear():
    graph = fresh_graph("resource-verbs")

    async def check():
        await graph.entities.create("Ada", "Person")
        await graph.entities.create("Engine", "Machine")
        relation = await graph.relations.create("person:ada", "WORKED_ON", "machine:engine")
        pref = await graph.preferences.create("person:ada", "choice", "machine:engine", strength=0.5)
        decision = await graph.decisions.create("Pick", summary="kept")
        kept = [
            (await graph.preferences.update(pref.id, strength=None, properties={"x": 1})).strength,
            (await graph.relations.update(relation.id, event_time=None, set_properties={"x": 1})).properties["x"],
            (await graph.decisions.update(decision.id, summary=None, title="Picked")).summary,
        ]
        cleared = [
            (await graph.preferences.update(pref.id, clear=["strength"])).strength,
            (await graph.relations.update(relation.id, clear=["x"])).properties.get("x"),
            (await graph.decisions.update(decision.id, clear=["summary"])).summary,
        ]
        assert kept == [0.5, 1, "kept"]
        assert cleared == [None, None, None]
        changed = await graph.relations.update(relation.id, set_properties={"a": 1, "b": 2})
        changed = await graph.relations.update(changed.id, clear=["a"], remove_properties=["b"])
        assert "a" not in changed.properties and "b" not in changed.properties
        changed = (await graph.relations.update_many([{"id": changed.id, "clear": ["flag"]}]))[0]
        assert "flag" not in changed.properties
        await graph.close()

    run(check())
