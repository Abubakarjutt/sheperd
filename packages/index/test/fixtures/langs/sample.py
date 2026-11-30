import os
from collections import OrderedDict as OD, defaultdict
from . import sibling


def top(a):
    """Top-level function.

    More text.
    """
    return helper(a)


class Base:
    """A base class."""

    def method(self):
        self.other()
        return os.path.join("a")

    class Nested:
        def deep(self):
            pass


@decorator
def decorated():
    pass
