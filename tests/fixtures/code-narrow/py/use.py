from typing import TYPE_CHECKING

from .shapes import Plain, Shape, Square

try:
    from ._speedups import fast
except ImportError:
    from ._pure import fast

try:
    from .left import pick
except ImportError:
    from .right import pick

if TYPE_CHECKING:
    from .shapes import Square as Typed
else:
    Typed = None


def guarded(item):
    if isinstance(item, Square) and item:
        item.side()
    item.side()
    if not isinstance(item, Square):
        return None
    return item.side()


def asserted(item: Shape, other: Shape):
    item.area()
    assert isinstance(item, Square)
    if isinstance(other, Square):
        other = Shape()
        other.side()
    return item.area()


def nested(item):
    if isinstance(item, Square):

        def inner():
            return item.side()

        return inner
    elif isinstance(item, Shape):
        return item.area()
    return None


def imported(shape: "Typed"):
    fast()
    pick()
    Typed()
    Plain().area()
    return shape.side()


def looped(item, n):
    if isinstance(item, Square):
        while n:
            item.side()
            item = Shape()
            n -= 1
