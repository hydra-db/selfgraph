"""Benchmark fuzzy entity resolution during a bulk insert.

Run from the repository root, with a Python that has this checkout installed:

    python benchmarks/fuzzy_resolution.py --sizes 400 800 1600

Each run inserts ``--sizes`` company and person names into a fresh embedded
graph with ``resolver="fuzzy"`` and reports the wall time.  The ``numbered``
shape shares long prefixes and differs only in a trailing number, the shape of a
bulk import of employees, projects, or model versions.  The ``wordy`` shape has
no distinguishing tokens at all, so it measures the shortlist's worst case.
"""

from __future__ import annotations

import argparse
import asyncio
import shutil
import statistics
import tempfile
import time
from pathlib import Path

from selfgraph import KuzuStore, SelfGraph, SQLiteStore

_VOCAB = [
    "amber",
    "basil",
    "cedar",
    "delta",
    "ember",
    "flint",
    "gamma",
    "hazel",
    "ivory",
    "jasper",
    "karma",
    "linen",
    "maple",
    "nectar",
    "onyx",
    "pearl",
    "quartz",
    "raven",
    "sable",
    "topaz",
    "umber",
    "violet",
    "willow",
    "xenon",
    "yarrow",
    "zephyr",
    "aspen",
    "birch",
    "coral",
    "dune",
    "elm",
    "fern",
    "grove",
    "heath",
    "iris",
    "juniper",
    "kelp",
    "larch",
    "moss",
    "nettle",
    "olive",
    "pine",
    "reed",
    "sage",
    "thyme",
    "vetch",
    "wheat",
    "yew",
    "alder",
    "bramble",
    "clover",
    "dogwood",
    "elder",
    "fir",
    "gorse",
    "holly",
    "indigo",
    "jade",
    "lotus",
    "myrtle",
    "nutmeg",
    "orchid",
    "plum",
    "rose",
]


def _wordy(i: int, salt: int) -> str:
    """Three vocabulary words chosen by index, unique for hundreds of thousands of values.

    @param i (int): the entity index.
    @param salt (int): shifts the choice so companies and people differ.
    @return (str): the name.
    """
    n = i * 3 + salt
    words = []
    for _ in range(3):
        words.append(_VOCAB[n % len(_VOCAB)])
        n //= len(_VOCAB)
    return "Acme Corporation " + " ".join(words)


SHAPES = {
    "numbered": lambda i: (f"Acme Corporation {i}", f"Jane Doe {i}"),
    "wordy": lambda i: (_wordy(i, 0), _wordy(i, 1)),
}


def _store(kind: str, directory: Path) -> KuzuStore | SQLiteStore:
    """One embedded store on a file in the given directory.

    @param kind (str): "kuzu" or "sqlite".
    @param directory (Path): the directory to put the graph file in.
    @return (KuzuStore | SQLiteStore): the store.
    """
    if kind == "sqlite":
        return SQLiteStore(str(directory / "graph.sqlite"))
    return KuzuStore(str(directory / "graph.kuzu"))


async def run(size: int, shape: str, store: str) -> float:
    """Insert ``size`` companies and ``size`` people and return the elapsed seconds.

    @param size (int): entities per type.
    @param shape (str): a key of SHAPES.
    @param store (str): "kuzu" or "sqlite".
    @return (float): the elapsed seconds.
    """
    make = SHAPES[shape]
    directory = Path(tempfile.mkdtemp(prefix="selfgraph-fuzzy-"))
    entities = []
    for kind in range(2):
        entities += [{"type": ("Company", "Person")[kind], "name": make(i)[kind]} for i in range(size)]
    started = time.perf_counter()
    try:
        async with SelfGraph(store=_store(store, directory), resolver="fuzzy") as graph:
            await graph.insert.facts({"entities": entities})
    finally:
        shutil.rmtree(directory, ignore_errors=True)
    return time.perf_counter() - started


async def main() -> None:
    """Run the requested sizes and print one line per measurement plus a median."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sizes", type=int, nargs="+", default=[400, 800, 1600])
    parser.add_argument("--shape", choices=sorted(SHAPES), default="numbered")
    parser.add_argument("--store", choices=["kuzu", "sqlite"], default="kuzu")
    parser.add_argument("--repeat", type=int, default=1, help="runs per size; the median is printed too")
    args = parser.parse_args()
    for size in args.sizes:
        times = [await run(size, args.shape, args.store) for _ in range(args.repeat)]
        for elapsed in times:
            print(f"{args.shape:8} {args.store:6} entities={2 * size:6d} seconds={elapsed:9.3f}")
        if len(times) > 1:
            print(f"{args.shape:8} {args.store:6} entities={2 * size:6d} median={statistics.median(times):10.3f}")


if __name__ == "__main__":
    asyncio.run(main())
