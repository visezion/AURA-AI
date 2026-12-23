"""Heading-aware chunking (~800 tokens with overlap).

Tokens are estimated at four characters each, which is deliberately provider-neutral. Chunks
never cross a heading boundary once they are at least half full, and the overlap is carried
only within a section, so retrieved chunks stay topically coherent.
"""

import re
from dataclasses import dataclass

TARGET_TOKENS = 800
OVERLAP_TOKENS = 100
CHARS_PER_TOKEN = 4
MAX_CHUNK_CHARS = 20_000
_HEADING = re.compile(r"^#{1,6}\s+\S")
_SENTENCE = re.compile(r"(?<=[.!?])\s+")


@dataclass(frozen=True)
class Chunk:
    ordinal: int
    text: str
    token_estimate: int


def estimate_tokens(value: str) -> int:
    return max(1, -(-len(value) // CHARS_PER_TOKEN))


def _split_long(paragraph: str, limit: int) -> list[str]:
    if len(paragraph) <= limit:
        return [paragraph]
    pieces: list[str] = []
    current = ""
    for sentence in _SENTENCE.split(paragraph):
        while len(sentence) > limit:  # no sentence boundary: hard split on whitespace
            cut = sentence.rfind(" ", 0, limit)
            cut = cut if cut > limit // 2 else limit
            if current:
                pieces.append(current)
                current = ""
            pieces.append(sentence[:cut].strip())
            sentence = sentence[cut:].strip()
        if current and len(current) + 1 + len(sentence) > limit:
            pieces.append(current)
            current = sentence
        else:
            current = f"{current} {sentence}".strip()
    if current:
        pieces.append(current)
    return [p for p in pieces if p]


def chunk_text(
    value: str, *, target_tokens: int = TARGET_TOKENS, overlap_tokens: int = OVERLAP_TOKENS
) -> list[Chunk]:
    target = min(target_tokens * CHARS_PER_TOKEN, MAX_CHUNK_CHARS)
    overlap = min(overlap_tokens * CHARS_PER_TOKEN, target // 2)
    units: list[str] = []
    for paragraph in re.split(r"\n{2,}", value.strip()):
        paragraph = paragraph.strip()
        if paragraph:
            units.extend(_split_long(paragraph, target))

    chunks: list[list[str]] = []
    current: list[str] = []
    size = 0
    heading: str | None = None
    chunk_headings: list[str | None] = []

    def flush(carry: bool) -> None:
        nonlocal current, size
        if not current:
            return
        chunks.append(current)
        chunk_headings.append(heading_at_start[0])
        kept: list[str] = []
        kept_size = 0
        if carry:
            for unit in reversed(current):
                if kept_size + len(unit) > overlap or _HEADING.match(unit):
                    break
                kept.insert(0, unit)
                kept_size += len(unit) + 2
            if not kept and not _HEADING.match(current[-1]) and overlap > 0:
                tail = current[-1][-overlap:]
                space = tail.find(" ")  # start at a word boundary
                tail = tail[space + 1 :] if 0 <= space < len(tail) - 1 else tail
                kept, kept_size = [tail], len(tail) + 2
        current, size = kept, kept_size
        heading_at_start[0] = heading

    heading_at_start: list[str | None] = [None]
    for unit in units:
        is_heading = bool(_HEADING.match(unit))
        if current and is_heading and size >= target // 2:
            flush(carry=False)
        elif current and size + len(unit) + 2 > target:
            flush(carry=True)
        if not current:
            heading_at_start[0] = heading
        current.append(unit)
        size += len(unit) + 2
        if is_heading:
            heading = unit.split("\n", 1)[0].lstrip("# ").strip()
    flush(carry=False)

    out: list[Chunk] = []
    for index, (parts, started_under) in enumerate(zip(chunks, chunk_headings, strict=True)):
        body = "\n\n".join(parts)
        if started_under and not _HEADING.match(parts[0]):
            body = f"[{started_under}]\n{body}"
        body = body[:MAX_CHUNK_CHARS]
        out.append(Chunk(ordinal=index, text=body, token_estimate=estimate_tokens(body)))
    return out
