from typing import Final

from .engine import Base, Engine, make


class Car(Base[int]):
    def __init__(self, spare: Engine):
        self.engine: Engine = make()
        self.backup: Final = Engine()
        self.spare = spare if spare else Engine()

    @property
    def motor(self) -> Engine:
        return self.engine

    def drive(self):
        self.engine.start()
        self.backup.start()
        self.spare.start()
        self.motor.stop()
        return self.ping()


def ignite(self: Engine):
    return self.start()


def run_all(engines: list["Engine"], flag):
    for e in engines:
        e.stop()
    picked = Engine() if flag else None
    picked.start()
    if (found := make()) is not None:
        found.stop()
    kept: Engine = make()
    kept = flag()
    return kept.start()
