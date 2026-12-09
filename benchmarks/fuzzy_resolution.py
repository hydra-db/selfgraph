"""Benchmark fuzzy entity resolution during a bulk insert.

Run from the repository root, with a Python that has this checkout installed:

    python benchmarks/fuzzy_resolution.py --sizes 400 800 1600

Each run inserts ``--sizes`` numbered company and person names into a fresh
embedded graph with ``resolver="fuzzy"`` and reports the wall time.  The names
share long prefixes and differ only in their trailing number, which is the
shape of a bulk import of employees, projects, or model versions.
"""

from __future__ import annotations

import argparse
import asyncio
import shutil
import tempfile
import time
from pathlib import Path

from selfgraph import KuzuStore, SelfGraph

SHAPES = {
    "numbered": ("Acme Corporation {i}", "Jane Doe {i}"),
    "similar": ("Acme Corporation", "Jane Doe"),
}


async def run(size: int, shape: str) -> float:
    """Insert ``size`` companies and ``size`` people and return the elapsed seconds.

    @param size (int): entities per type.
    @param shape (str): a key of SHAPES, the name template pair.
    @return (float): the elapsed seconds.
    """
    company, person = SHAPES[shape]
    directory = Path(tempfile.mkdtemp(prefix="selfgraph-fuzzy-"))
    entities = [{"type": "Company", "name": company.format(i=f" {i}" if "{i}" in company else "")} for i in range(size)]
    entities += [{"type": "Person", "name": person.format(i=f" {i}" if "{i}" in person else "")} for i in range(size)]
    started = time.perf_counter()
    try:
        async with SelfGraph(store=KuzuStore(str(directory / "graph.kuzu")), resolver="fuzzy") as graph:
            await graph.insert.facts({"entities": entities})
    finally:
        shutil.rmtree(directory, ignore_errors=True)
    return time.perf_counter() - started


async def main() -> None:
    """Run the requested sizes and print one line per measurement."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sizes", type=int, nargs="+", default=[400, 800, 1600])
    parser.add_argument("--shape", choices=sorted(SHAPES), default="numbered")
    args = parser.parse_args()
    for size in args.sizes:
        elapsed = await run(size, args.shape)
        print(f"{args.shape:9} entities={2 * size:5d} seconds={elapsed:8.3f}")


if __name__ == "__main__":
    asyncio.run(main())
