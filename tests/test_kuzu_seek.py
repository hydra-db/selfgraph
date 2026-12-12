from __future__ import annotations

import asyncio
import random

import pytest
from helpers import KUZU, EmbeddedStore

pytestmark = pytest.mark.skipif(not KUZU, reason="list reads by primary key are KuzuStore's")

NS = "default"


async def _seeded(rng: random.Random) -> tuple[EmbeddedStore, list[str]]:
    """Open an in-memory store holding random entities and relations with unique sort keys.

    @param rng (random.Random): the random source.
    @return (tuple[KuzuStore, list[str]]): the store and its entity ids.
    """
    store = EmbeddedStore(":memory:", max_db_size=1 << 30)
    await store.initialize()
    ids = [f"t:{i:02d}" for i in range(30)]
    await store.upsert_nodes(NS, "Entity", [(id, {"id": id, "name": id}) for id in ids])
    triples = rng.sample([(a, b, t) for a in ids for b in ids for t in ("KNOWS", "LIKES")], 160)
    rows = []
    for n, (a, b, t) in enumerate(triples):
        props = {"revision": rng.randint(1, 3), "is_current": rng.random() < 0.7}
        if rng.random() < 0.8:
            props["id"] = f"relation:{rng.randint(0, 10**6):07d}:{n}"
        rows.append((t, a, b, props))
    await store.create_edges(NS, "Entity", "Entity", rows)
    return store, ids


def _edge_key(edge: dict) -> tuple:
    props = edge["props"]
    sid = props.get("id")
    return (sid is None, sid or "", props.get("revision"), edge["from_id"], edge["to_id"], edge["type"])


def test_list_reads_send_one_statement_and_match_per_id_reads():
    async def check():
        rng = random.Random(20261210)
        store, ids = await _seeded(rng)
        try:
            sent: list[str] = []
            plan = store._plan

            def recorded(conn, query):
                sent.append(query)
                return plan(conn, query)

            store._plan = recorded
            texts = []
            for size in (2, 5, 20):
                sent.clear()
                keys = ids[:size]
                await store.match_edges(NS, from_label="Entity", from_in=keys, limit=10)
                await store.match_edges(NS, from_label="Entity", to_in=keys, order_by="revision", limit=10)
                await store.match_nodes(NS, "Entity", any_of={"id": keys}, limit=10)
                await store.nodes_exist(NS, "Entity", keys)
                texts.append(list(sent))
            assert texts[0] == texts[1] == texts[2]
            assert not any("UNION" in query for query in texts[0])
            for _ in range(40):
                keys = [rng.choice([*ids, "t:missing"]) for _ in range(rng.randint(2, 32))]
                side = rng.choice(["from_in", "to_in"])
                options = {"from_label": "Entity", "current_only": rng.random() < 0.5}
                if rng.random() < 0.3:
                    options["type"] = rng.choice(["KNOWS", "LIKES"])
                order_by = rng.choice(["id", "revision"])
                skip, limit = rng.randint(0, 12), rng.randint(1, 15)
                got = await store.match_edges(NS, **options, **{side: keys}, order_by=order_by, skip=skip, limit=limit)
                merged = []
                for key in dict.fromkeys(keys):
                    merged += await store.match_edges(
                        NS, **options, **{side: [key]}, order_by=order_by, skip=0, limit=skip + limit
                    )
                sort = _edge_key if order_by == "id" else lambda e: _edge_key(e)[2:]
                assert got == sorted(merged, key=sort)[skip : skip + limit]
                node_keys = keys[: rng.randint(2, len(keys))]
                nodes = await store.match_nodes(NS, "Entity", any_of={"id": node_keys}, skip=skip, limit=limit)
                assert [n["id"] for n in nodes] == sorted(set(node_keys) & set(ids))[skip : skip + limit]
                assert await store.nodes_exist(NS, "Entity", node_keys) == set(node_keys) & set(ids)
        finally:
            await store.close()

    asyncio.run(check())
