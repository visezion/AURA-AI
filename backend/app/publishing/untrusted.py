"""Sanitisation of untrusted third-party text (mentions, replies, display names, URLs).

Everything fetched from a provider about other people is data. It is stored as plain text,
length bounded, stripped of markup, control and bidirectional-override characters, and is only
ever displayed. It is never interpreted as an instruction or fed into an agent prompt.
"""

import html
import re
import unicodedata

MAX_REMOTE_TEXT = 1000
MAX_NAME = 200
MAX_HANDLE = 300

_BREAKS = re.compile(r"(?i)<\s*(?:br\s*/?|/p)\s*>")
_TAG = re.compile(r"<[^>]*>")
# C0/C1 controls (except tab/newline), zero-width, bidi embeddings/overrides/isolates, BOM.
_UNSAFE = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f​-‏‪-‮⁦-⁩﻿]")
_SPACES = re.compile(r"[ \t]+")
_BLANKS = re.compile(r"\n{3,}")


def sanitize_remote_text(value: object, limit: int = MAX_REMOTE_TEXT) -> str:
    """Plain-text, bounded, markup-free rendering of untrusted text."""
    if not isinstance(value, str):
        return ""
    text = _BREAKS.sub("\n", value)
    text = html.unescape(_TAG.sub("", text))
    text = unicodedata.normalize("NFC", text)
    text = _UNSAFE.sub("", text)
    text = _SPACES.sub(" ", text)
    text = "\n".join(line.strip() for line in text.splitlines())
    return _BLANKS.sub("\n\n", text).strip()[:limit]


def sanitize_inline(value: object, limit: int) -> str:
    """Single-line variant for names and handles."""
    return " ".join(sanitize_remote_text(value, limit * 2).split())[:limit]


def safe_https_url(value: object, limit: int = 1000) -> str | None:
    """Return the value only when it is a plain https URL (the console renders it as a link)."""
    if not isinstance(value, str) or len(value) > limit or not value.startswith("https://"):
        return None
    if any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in value):
        return None
    return value
