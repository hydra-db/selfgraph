from typing import Generic, TypeVar

T = TypeVar("T")


class Engine:
    def start(self):
        return 1

    def stop(self):
        return 0


class Base(Generic[T]):
    def ping(self):
        return 2


def make() -> Engine:
    return Engine()
