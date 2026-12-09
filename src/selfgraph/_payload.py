from __future__ import annotations

import re

__all__ = ["context_payload", "quote_fence"]


def context_payload(text: str, *, header: str | None = None) -> str:
    """Contain stored content before admitting it to an LLM prompt's SDK-owned structure.

    @param text (str): a source passage or assembled graph record, never its trust header.
    @param header (str | None): preserve passage lines and label each with this source header, such as "SOURCE".
    @return (str): display-safe content with no unlabelled physical lines.
    """
    rendered = [
        "".join(
            f"\\u{ord(c):04x}"
            if (ord(c) < 32 and c != "\t")
            or 127 <= ord(c) <= 159
            or ord(c) in (0x061C, 0x200E, 0x200F)
            or 0x202A <= ord(c) <= 0x202E
            or 0x2066 <= ord(c) <= 0x2069
            else c
            for c in row
        )
        for row in re.split(r"\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]", text)
    ]
    return "\n".join(f"{header} | {row}" for row in rendered) if header else "\\n".join(rendered)


def quote_fence(text: str, mark: str, minimum: int) -> str:
    """A fence of ``mark`` repeated past the longest run of it in ``text``, so the text cannot close it.

    @param text (str): the content the fence wraps.
    @param mark (str): the single fence character.
    @param minimum (int): the shortest fence.
    @return (str): the fence.
    """
    return mark * max(minimum, 1 + max(map(len, re.findall(f"{re.escape(mark)}+", text)), default=0))
