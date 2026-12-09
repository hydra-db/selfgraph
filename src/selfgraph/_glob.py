from __future__ import annotations

__all__ = ["ANY", "DIRS", "NAME_STAR", "PATH_STAR", "Glob", "Token", "char_class", "literal"]

_LITERAL, _ONE, _STAR, _SKIP = range(4)
_CACHED = 4096

Token = tuple[int, object, object]

NAME_STAR: Token = (_STAR, False, None)
PATH_STAR: Token = (_STAR, True, None)
ANY: Token = (_ONE, (), True)
DIRS: tuple[Token, ...] = ((_SKIP, 3, None), PATH_STAR, (_LITERAL, "/", None))


def literal(ch: str) -> Token:
    """Build a token that matches one exact character.

    @param ch (str): the character.
    @return (Token): the token.
    """
    return (_LITERAL, ch, None)


def char_class(ranges: tuple[tuple[str, str], ...], negate: bool) -> Token:
    """Build a token that matches one character other than a slash, inside the ranges or, negated, outside them.

    @param ranges (tuple[tuple[str, str], ...]): the inclusive character ranges.
    @param negate (bool): whether the class matches characters outside the ranges.
    @return (Token): the token.
    """
    return (_ONE, ranges, negate)


class _State:
    __slots__ = ("accept", "mask", "moves")

    def __init__(self, mask: int, accept: bool) -> None:
        self.mask = mask
        self.accept = accept
        self.moves: dict[str, _State] = {}


class Glob:
    __slots__ = ("_moves", "_start", "_states", "_tokens")

    def __init__(self, tokens: list[Token]) -> None:
        self._tokens = tokens
        self._states: dict[int, _State] = {}
        self._moves = 0
        self._start = self._state(self._close(1))

    def _state(self, mask: int) -> _State:
        """Find or build the matcher state for a set of token positions.

        @param mask (int): the positions, one bit each.
        @return (_State): the state.
        """
        found = self._states.get(mask)
        if found is None:
            found = _State(mask, bool(mask >> len(self._tokens) & 1))
            if len(self._states) < _CACHED:
                self._states[mask] = found
        return found

    def _close(self, mask: int) -> int:
        """Add every position reachable from a set without reading a character.

        @param mask (int): the positions, one bit each.
        @return (int): the positions and everything they reach.
        """
        for i, (kind, arg, _) in enumerate(self._tokens):
            if mask >> i & 1:
                if kind == _STAR:
                    mask |= 1 << (i + 1)
                elif kind == _SKIP:
                    mask |= 1 << (i + 1) | 1 << (i + arg)  # type: ignore[operator]
        return mask

    def _step(self, state: _State, ch: str) -> _State:
        """Read one character from a state.

        @param state (_State): the current state.
        @param ch (str): the character.
        @return (_State): the next state, with no positions when nothing can match.
        """
        mask = state.mask
        out = 0
        for i, (kind, arg, extra) in enumerate(self._tokens):
            if not mask >> i & 1:
                continue
            if kind == _LITERAL:
                if ch == arg:
                    out |= 1 << (i + 1)
            elif kind == _ONE:
                if ch != "/" and any(lo <= ch <= hi for lo, hi in arg) is not extra:  # type: ignore[attr-defined]
                    out |= 1 << (i + 1)
            elif kind == _STAR and (arg or ch != "/"):
                out |= 1 << i
        found = self._state(self._close(out))
        if self._moves < _CACHED:
            self._moves += 1
            state.moves[ch] = found
        return found

    def fullmatch(self, text: str) -> bool:
        """Decide whether the whole text matches, in time linear in its length.

        @param text (str): the slash-separated path.
        @return (bool): True when the glob matches all of it.
        """
        state = self._start
        for ch in text:
            following = state.moves.get(ch)
            state = self._step(state, ch) if following is None else following
            if not state.mask:
                return False
        return state.accept
