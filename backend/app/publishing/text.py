"""Post text helpers: grapheme-aware length and Bluesky link facets (UTF-8 byte offsets)."""

import re
import unicodedata
from typing import Any

BLUESKY_MAX_GRAPHEMES = 300
BLUESKY_MAX_BYTES = 3000

_URL = re.compile(r"https?://[^\s<>\"']+", re.IGNORECASE)
_TRAILING = ".,;:!?)]}'\""
_ZWJ = "‍"


def _extends(previous: str, char: str, regional_run: int) -> bool:
    code = ord(char)
    if char == _ZWJ or 0xFE00 <= code <= 0xFE0F or 0x1F3FB <= code <= 0x1F3FF:
        return True
    if 0xE0020 <= code <= 0xE007F or 0x20D0 <= code <= 0x20FF:
        return True
    if unicodedata.category(char) in {"Mn", "Me", "Mc"}:
        return True
    if previous == _ZWJ and code > 0x2000:
        return True
    if previous == "\r" and char == "\n":
        return True
    return 0x1F1E6 <= code <= 0x1F1FF and regional_run % 2 == 1


def grapheme_length(value: str) -> int:
    """Approximate extended grapheme cluster count (combining marks, ZWJ emoji sequences,
    variation selectors, skin tones, flags, CRLF) without an extra dependency."""
    count = 0
    previous = ""
    regional_run = 0
    for char in value:
        is_regional = 0x1F1E6 <= ord(char) <= 0x1F1FF
        if not previous or not _extends(previous, char, regional_run):
            count += 1
        regional_run = regional_run + 1 if is_regional else 0
        previous = char
    return count


def link_facets(value: str) -> list[dict[str, Any]]:
    """app.bsky.richtext.facet link facets. Offsets are UTF-8 byte indices, not str indices."""
    facets: list[dict[str, Any]] = []
    for match in _URL.finditer(value):
        url = match.group(0)
        stripped = url.rstrip(_TRAILING)
        if url.endswith(")") and "(" in stripped:
            stripped = url.rstrip(".,;:!?'\"")
        if len(stripped) < len("http://x"):
            continue
        start = len(value[: match.start()].encode())
        end = start + len(stripped.encode())
        facets.append(
            {
                "index": {"byteStart": start, "byteEnd": end},
                "features": [{"$type": "app.bsky.richtext.facet#link", "uri": stripped}],
            }
        )
    return facets
