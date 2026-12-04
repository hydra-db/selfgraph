from helpers import fresh_graph, run

from selfgraph import EntityMatch, Neighbor, PathStep, RetrievalSeed, SearchHit


def test_result_items_share_the_entity_accessor():
    graph = fresh_graph("result-entity")
    entity = run(graph.entities.create("Ada", "Person"))
    other = run(graph.entities.create("Engine", "Machine"))
    relation = run(graph.relations.create(other.id, "BUILT_BY", entity.id))
    seed = run(graph.retrieve(entity_ids=[entity.id])).seeds[0]
    items = [
        seed,
        SearchHit(kind="entity", id=entity.id, score=1, entity=entity),
        Neighbor(entity=entity, distance=1),
        EntityMatch(entity=entity, score=1, matched="name"),
        PathStep(entity=entity, relation=relation, direction="out"),
    ]
    assert [item.entity.id for item in items] == [entity.id] * 5
    assert seed.id == seed.entity.id
    assert RetrievalSeed(id=entity.id, score=1).entity is None
    assert SearchHit(kind="passage", id="chunk:a", score=1).entity is None
